import { _t } from "@web/core/l10n/translation";
import { markRaw } from "@odoo/owl";
import { EcrClient, EcrError, EcrTransportError, isAbortError, sleep } from "./ecr_client";
import * as compat from "./compat";

const RETRY_INTERVAL = 30000;
const BUSY_RETRIES = 10; // END_SESSION answered "busy" this many times (1 s apart) => force it
const RESUME_INTERVAL = 10 * 60 * 1000;
const DAY = 24 * 3600 * 1000;
const MIN_PROTOCOL = 3;
const BUYER_TIMEOUT = 20000; // the terminal looks the buyer up on the Freedelity platform
const BUYER_SETTLE = 5000;

const round = (value, digits = 2) => {
    const factor = 10 ** digits;
    return Math.round((value + Number.EPSILON) * factor) / factor;
};

/**
 * Everything the point of sale does with the Freedelity terminal.
 *
 * One terminal session per order, identified by the order uuid. The END_SESSION that registers the
 * sale is written to a persistent outbox (localStorage) before being sent, so a sale is never lost
 * when the terminal is unreachable: it is retried until the terminal acknowledges it. The sale is also
 * stored on the order, so another register (or this one after its browser data was cleared) takes over.
 * The terminal itself queues the sale towards the Freedelity platform when its Internet link is down.
 */
export class FreedelityManager {
    constructor(pos) {
        this.pos = pos;
        this.client = markRaw(
            new EcrClient(pos.config.freedelity_terminal_host, pos.config.freedelity_terminal_port)
        );
        this.origins = {}; // refunded orders this page does not have, by id
        this.sessions = {};
        this.outbox = this._loadOutbox();
        this.terminalStatus = "unknown"; // unknown | online | offline | unsupported
        this._flushing = null;
        this._timer = null;
    }

    start() {
        this._timer = setInterval(() => this.flush(), RETRY_INTERVAL);
        // "online": browser back on the network; "pos-network-online": Odoo 19 reconnected to its server.
        window.addEventListener("online", () => this.flush());
        window.addEventListener("pos-network-online", () => this.flush());
        setInterval(() => this.resumePendingSales(), RESUME_INTERVAL);
        this.checkTerminal()
            .then(() => this.resumePendingSales())
            .then(() => this._warnOldSales());
    }

    get voucherProduct() {
        return this.pos.config.freedelity_voucher_product_id;
    }

    get vouchersArePayments() {
        return this.pos.config.freedelity_voucher_mode === "payment" && Boolean(this.voucherPaymentMethod);
    }

    get voucherPaymentMethod() {
        return this.pos.config.freedelity_voucher_payment_method_id;
    }

    get pendingCount() {
        return this.outbox.filter((entry) => entry.phase === "terminal").length;
    }

    async checkTerminal() {
        try {
            const reply = await this.client.send({ action: "get_version" });
            if (Number(reply.maxProtocolVersion) < MIN_PROTOCOL) {
                this.terminalStatus = "unsupported";
                this.pos.notification.add(
                    _t(
                        "The Freedelity terminal runs an outdated application (%s). Update it to use it with Odoo.",
                        reply.app || "?"
                    ),
                    { type: "danger", sticky: true }
                );
                return false;
            }
            this.terminalStatus = "online";
            return true;
        } catch (error) {
            this.terminalStatus = "offline";
            const message = (await this._localNetworkDenied())
                ? _t(
                      "This browser blocks access to the Freedelity terminal. Allow \"Local network access\" for this site in the browser settings, then reload the point of sale."
                  )
                : this.errorMessage(error);
            this.pos.notification.add(message, { type: "warning", sticky: true });
            return false;
        }
    }

    /** True when Chrome's Local Network Access permission was refused for this site. */
    async _localNetworkDenied() {
        try {
            const status = await navigator.permissions.query({ name: "local-network-access" });
            return status.state === "denied";
        } catch {
            return false; // browser without Local Network Access: nothing to allow
        }
    }

    errorMessage(error) {
        if (error instanceof EcrTransportError) {
            return _t(
                "The Freedelity terminal (%s) cannot be reached. Check that it is switched on, on the same network, and that it allows this device.",
                this.client.host
            );
        }
        if (error instanceof EcrError) {
            const messages = {
                busy: _t("The terminal is busy with another customer."),
                cancelled: _t("The identification was cancelled on the terminal."),
                session_not_found: _t("The terminal no longer knows this order."),
                unprovisioned: _t("The terminal is not configured yet (unprovisioned)."),
                unsupported: _t("The terminal does not support this operation. Update its application."),
                missing_parameter: _t("The terminal rejected the request (missing parameter)."),
            };
            return messages[error.reason] || error.message;
        }
        return error?.message || String(error);
    }

    // ------------------------------------------------------------------ sessions
    getSession(order) {
        if (!this.sessions[order.uuid]) {
            this.sessions[order.uuid] = {
                started: false,
                status: order.freedelity_customer_id ? "identified" : "idle",
                error: null,
                vouchersStatus: "none",
                vouchers: this._storedVouchers(order),
            };
            if (this.sessions[order.uuid].vouchers.length) {
                this.sessions[order.uuid].vouchersStatus = "loaded";
            }
        }
        return this.sessions[order.uuid];
    }

    _storedVouchers(order) {
        try {
            return JSON.parse(order.freedelity_data || "{}").vouchers || [];
        } catch {
            return [];
        }
    }

    async _ensureStarted(order) {
        const session = this.getSession(order);
        if (!session.started) {
            await this.client.send({ action: "start_session", id: order.uuid, force_active: false });
            session.started = true;
        }
        return session;
    }

    /**
     * Open the session on the terminal and display it. Rejects with EcrError("busy") when another
     * session is displayed and `force` is false.
     */
    async activate(order, { force = false } = {}) {
        await this._ensureStarted(order);
        await this.client.send({ action: "select_session", id: order.uuid, only_if_idle: !force });
    }

    /** Wait (in the background) for the customer to identify, then fetch their vouchers. */
    identify(order) {
        const session = this.getSession(order);
        if (session.status === "waiting" || session.status === "identified") {
            return;
        }
        const controller = new AbortController();
        session.controller = markRaw(controller);
        session.status = "waiting";
        session.error = null;
        const { signal } = controller;
        (async () => {
            await this._ensureStarted(order);
            const reply = await this.client.poll(
                { action: "get_customer_details", id: order.uuid, early: true },
                { signal }
            );
            this._setCustomer(order, reply.customer || {});
            session.status = "identified";
            await this.loadVouchers(order, signal);
        })()
            .catch((error) => {
                if (isAbortError(error) || signal.aborted) {
                    if (session.status === "waiting") {
                        session.status = "idle";
                    }
                    return;
                }
                session.status = order.freedelity_customer_id ? "identified" : "error";
                session.error = this.errorMessage(error);
            })
            .finally(() => {
                if (session.controller === controller) {
                    session.controller = null;
                }
            });
    }

    _setCustomer(order, customer) {
        order.freedelity_customer_id = Number(customer.id) || 0;
        order.freedelity_customer_name = [customer.firstname, customer.name].filter(Boolean).join(" ");
        order.freedelity_points = Math.round(Number(customer.points) || 0);
    }

    async loadVouchers(order, signal) {
        const session = this.getSession(order);
        session.vouchersStatus = "loading";
        try {
            const reply = await this.client.poll({ action: "get_vouchers", id: order.uuid }, { signal });
            session.vouchers = (reply.vouchers || []).filter((voucher) => !voucher.hide);
            order.freedelity_data = JSON.stringify({ vouchers: session.vouchers });
            session.vouchersStatus = "loaded";
        } catch (error) {
            if (isAbortError(error) || signal?.aborted) {
                session.vouchersStatus = "none";
                return;
            }
            session.vouchersStatus = "error";
            session.error = this.errorMessage(error);
        }
    }

    /** Auto-start: open the session as soon as the order gets its first product. */
    async startInBackground(order) {
        const session = this.getSession(order);
        if (session.started || order.freedelity_customer_id || this.terminalStatus === "unsupported") {
            return;
        }
        try {
            await this.activate(order);
        } catch (error) {
            if (!(error instanceof EcrError && error.reason === "busy")) {
                return;
            }
            // Another order is displayed: the session stays open, the cashier can display it later.
        }
        this.identify(order);
    }

    async searchCustomers(order, pattern, zipcode, signal) {
        await this._ensureStarted(order);
        const command = { action: "search_customer", id: order.uuid, pattern };
        if (zipcode) {
            command.zipcode = String(zipcode);
        }
        const reply = await this.client.poll(command, { signal });
        return reply.customers || [];
    }

    async selectCustomer(order, customerId, signal) {
        await this._ensureStarted(order);
        await this.client.poll(
            { action: "select_customer", id: order.uuid, customer: Number(customerId) },
            { signal }
        );
        const session = this.getSession(order);
        if (session.status !== "waiting") {
            session.status = "idle";
            this.identify(order);
        }
    }

    /** Stop waiting for the customer and give the terminal screen back. */
    async cancel(order) {
        const session = this.getSession(order);
        session.controller?.abort();
        if (session.started) {
            await this.client.send({ action: "unselect_session", id: order.uuid }).catch(() => {});
        }
    }

    /** The order was deleted: close its session on the terminal without registering a sale. */
    async close(order) {
        const session = this.sessions[order.uuid];
        if (!session) {
            return;
        }
        session.controller?.abort();
        delete this.sessions[order.uuid];
        if (session.started) {
            await this.client.send({ action: "end_session", id: order.uuid, force: true }).catch(() => {});
        }
    }

    // ------------------------------------------------------------------ vouchers
    isVoucherLine(line) {
        return Boolean(line.freedelity_voucher_id) || line.product_id?.id === this.voucherProduct?.id;
    }

    /** False for vouchers and for products excluded from Freedelity (empties, deposits). */
    isGoodsLine(line) {
        return !this.isVoucherLine(line) && !line.product_id?.freedelity_excluded;
    }

    goodsLines(order) {
        return compat.getLines(order).filter((line) => this.isGoodsLine(line));
    }

    voucherPayments(order) {
        return compat.getPayments(order).filter((payment) => payment.freedelity_voucher_id);
    }

    goodsTotal(order) {
        return round(this.goodsLines(order).reduce((sum, line) => sum + compat.getLinePriceIncl(line), 0));
    }

    appliedVoucherIds(order) {
        return new Set(this.appliedVoucherAmounts(order).keys());
    }

    voucherAmount(voucher) {
        const balance = Number(voucher.balance) || 0;
        return balance > 0 ? balance : Number(voucher.value) || 0;
    }

    isPercentVoucher(voucher) {
        return Number(voucher.percentage) > 0;
    }

    /** Why `voucher` cannot be used on `order`, or null when it can. */
    voucherBlocker(order, voucher) {
        const total = this.goodsTotal(order);
        if (total <= 0) {
            return _t("Add products first");
        }
        const minimum = Number(voucher.minpurchase) || 0;
        if (minimum > 0 && total < minimum) {
            return _t("Minimum purchase %s", compat.formatCurrency(this.pos, minimum));
        }
        if (!this.isPercentVoucher(voucher) && this.voucherAmount(voucher) <= 0) {
            return _t("No balance left");
        }
        return null;
    }

    /**
     * What each of `vouchers` is worth on `order`: [{voucher, amount}], in the order they are used.
     * A voucher never exceeds the goods it applies to. As a payment it cannot exceed the amount due
     * either (empties brought back may lower it): no change is given on a voucher.
     */
    planVouchers(order, vouchers) {
        const goodsTotal = this.goodsTotal(order);
        let remaining = goodsTotal;
        if (this.vouchersArePayments) {
            remaining = Math.min(remaining, round(compat.getOrderTotal(order)));
        }
        const plan = [];
        for (const voucher of vouchers) {
            if (this.voucherBlocker(order, voucher) || remaining <= 0) {
                continue;
            }
            const value = this.isPercentVoucher(voucher)
                ? (goodsTotal * Number(voucher.percentage)) / 100
                : this.voucherAmount(voucher);
            const amount = Math.min(round(value), remaining);
            remaining = round(remaining - amount);
            plan.push({ voucher, amount });
        }
        return plan;
    }

    /** Replace the vouchers of `order` by `vouchers`. Returns the total amount they are worth. */
    async applyVouchers(order, vouchers) {
        for (const line of compat.getLines(order).filter((line) => this.isVoucherLine(line))) {
            compat.removeLine(order, line);
        }
        for (const payment of this.voucherPayments(order)) {
            compat.removePayment(order, payment);
        }
        const plan = this.planVouchers(order, vouchers);
        for (const { voucher, amount } of plan) {
            if (this.vouchersArePayments) {
                compat.addVoucherPayment(order, this.voucherPaymentMethod, amount, voucher.id);
            } else {
                await this._addDiscountLines(order, voucher, amount);
            }
        }
        return round(plan.reduce((sum, { amount }) => sum + amount, 0));
    }

    /**
     * Discount `amount` (tax included) with one line per tax group, in proportion to the goods of each
     * group, so the taxable base of every rate is reduced. Groups with a negative total (goods brought
     * back) take no part, and the last group gets the rounding difference.
     */
    async _addDiscountLines(order, voucher, amount) {
        const product = this.voucherProduct;
        if (!product) {
            return;
        }
        const groups = Object.entries(compat.linesGroupedByTax(order))
            .map(([taxIds, lines]) => {
                const goods = lines.filter((line) => this.isGoodsLine(line));
                const taxes = taxIds
                    .split(",")
                    .filter((id) => id !== "")
                    .map((id) => this.pos.models["account.tax"].get(Number(id)))
                    .filter((tax) => tax && compat.canBeDiscounted(tax));
                return {
                    taxes,
                    base: compat.baseAmount(order, goods),
                    total: round(goods.reduce((sum, line) => sum + compat.getLinePriceIncl(line), 0)),
                };
            })
            .filter((group) => group.total > 0);
        const total = groups.reduce((sum, group) => sum + group.total, 0);
        let remaining = amount;
        for (const [index, group] of groups.entries()) {
            const share =
                index === groups.length - 1 ? remaining : round((amount * group.total) / total);
            remaining = round(remaining - share);
            if (share > 0) {
                await compat.addDiscountLine(this.pos, order, {
                    product,
                    priceUnit: (-share * group.base) / group.total,
                    taxes: group.taxes,
                    name: voucher.name || _t("Freedelity voucher"),
                    voucherId: voucher.id,
                });
            }
        }
    }

    /** Amount (tax included) each applied voucher takes off or pays: Map(voucher id => amount). */
    appliedVoucherAmounts(order) {
        const amounts = new Map();
        const add = (id, amount) => amounts.set(id, round((amounts.get(id) || 0) + amount));
        for (const line of compat.getLines(order).filter((line) => line.freedelity_voucher_id)) {
            add(line.freedelity_voucher_id, -compat.getLinePriceIncl(line));
        }
        for (const payment of this.voucherPayments(order)) {
            add(payment.freedelity_voucher_id, compat.getPaymentAmount(payment));
        }
        return amounts;
    }

    /** Vouchers applied to `order` as the terminal described them, or null when one is unknown. */
    _appliedVouchers(order) {
        const known = this.getSession(order).vouchers;
        const vouchers = [...this.appliedVoucherAmounts(order).keys()].map((id) =>
            known.find((voucher) => voucher.id === id)
        );
        return vouchers.every(Boolean) ? vouchers : null;
    }

    /** True when the order changed since its vouchers were applied, so their amounts are wrong. */
    vouchersOutdated(order) {
        const amounts = this.appliedVoucherAmounts(order);
        const vouchers = this._appliedVouchers(order);
        if (!amounts.size || !vouchers) {
            return false;
        }
        const plan = new Map(
            this.planVouchers(order, vouchers).map(({ voucher, amount }) => [voucher.id, amount])
        );
        return vouchers.some((voucher) => {
            const difference = (plan.get(voucher.id) || 0) - amounts.get(voucher.id);
            // Using less than the balance is fine when the voucher may be used in several times.
            return voucher.partialauthorized && difference > 0 ? false : Math.abs(difference) >= 0.05;
        });
    }

    /** Before the payment: bring the vouchers in line with the final content of the order. */
    async refreshVouchers(order) {
        if (!compat.isRefundOrder(order) && this.vouchersOutdated(order)) {
            const amount = await this.applyVouchers(order, this._appliedVouchers(order));
            this.pos.notification.add(
                _t("The order changed: its vouchers are now worth %s.", compat.formatCurrency(this.pos, amount)),
                { type: "warning" }
            );
        }
    }

    /** Why `order` cannot be validated because of its vouchers, or null. */
    validationBlocker(order) {
        if (compat.isRefundOrder(order)) {
            return null;
        }
        if (
            this.vouchersArePayments &&
            compat
                .getPayments(order)
                .some(
                    (payment) =>
                        payment.payment_method_id.id === this.voucherPaymentMethod.id &&
                        !payment.freedelity_voucher_id &&
                        compat.getPaymentAmount(payment)
                )
        ) {
            return _t(
                "Remove the payment \"%s\" and use the Freedelity button to pay with a voucher of the customer.",
                this.voucherPaymentMethod.name
            );
        }
        if (this.vouchersOutdated(order)) {
            return _t("The order changed after its vouchers were applied. Apply them again with the Freedelity button.");
        }
        return null;
    }

    // ------------------------------------------------------------------ sale
    /** The order the goods of `line` were bought with; undefined when it is unknown here. */
    originOf(line) {
        const refunded = line.refunded_orderline_id;
        return refunded?.order_id || this.origins[refunded?.raw.order_id];
    }

    /** Paid orders are not always reloaded with the page: read the ones `order` refunds. */
    async loadOrigins(order) {
        const ids = compat
            .getLines(order)
            .filter((line) => line.refunded_orderline_id && !this.originOf(line))
            .map((line) => line.refunded_orderline_id.raw.order_id)
            .filter((id) => typeof id === "number");
        if (!ids.length) {
            return;
        }
        try {
            const fields = ["freedelity_customer_id", "freedelity_customer_name", "freedelity_sync_state"];
            for (const origin of await this.pos.data.orm.read("pos.order", [...new Set(ids)], fields)) {
                this.origins[origin.id] = origin;
            }
        } catch (error) {
            // Never keep a refund from being paid: onOrderValidated tells the cashier.
            console.warn("Freedelity: the refunded orders could not be read", error);
        }
    }

    /** The Freedelity customer who got points for the goods `line` brings back, or 0. */
    buyerOf(line) {
        const origin = this.originOf(line);
        return ["pending", "done"].includes(origin?.freedelity_sync_state) ? origin.freedelity_customer_id : 0;
    }

    /**
     * Whose sale `order` is and the goods that count for it. Goods brought back count (negatively) for
     * the customer who got points for them, never for somebody else. A refund nobody identified for
     * goes to that buyer.
     */
    saleParties(order) {
        const lines = this.goodsLines(order).filter((line) => compat.getLineQty(line));
        const buyers = lines.map((line) => this.buyerOf(line)).filter(Boolean);
        const customer = order.freedelity_customer_id || buyers[0] || 0;
        return {
            customer,
            lines: lines.filter((line) => !line.refunded_orderline_id || this.buyerOf(line) === customer),
            otherBuyers: buyers.some((buyer) => buyer !== customer),
            unknownOrigin: lines.some((line) => line.refunded_orderline_id && !this.originOf(line)),
        };
    }

    /** What the vouchers used on the goods brought back were worth: it is not paid back to the customer. */
    _returnedVouchers(order, customer) {
        const lines = compat
            .getLines(order)
            .filter((line) => this.isVoucherLine(line) && this.buyerOf(line) === customer)
            .reduce((sum, line) => sum + compat.getLinePriceIncl(line), 0);
        const payments = compat
            .getPayments(order)
            .filter(
                (payment) =>
                    compat.isRefundOrder(order) &&
                    !payment.freedelity_voucher_id &&
                    payment.payment_method_id.id === this.voucherPaymentMethod?.id
            )
            .reduce((sum, payment) => sum - compat.getPaymentAmount(payment), 0);
        return round(lines + payments);
    }

    buildSale(order, { customer, lines } = this.saleParties(order)) {
        const products = lines.map((line) => {
            const product = line.product_id;
            const qty = compat.getLineQty(line);
            const category = (product.pos_categ_ids || [])[0];
            const item = {
                name: compat.getLineName(line),
                ref: product.default_code || product.barcode || String(product.id),
                cat: category?.name || _t("Other"),
                catref: String(category?.id || 0),
                quantity: qty,
                price: round(compat.getLinePriceIncl(line) / qty, 4),
                promotion: compat.getLineDiscount(line) > 0,
            };
            if (product.barcode) {
                item.ean = product.barcode;
            }
            return item;
        });
        const usage = [];
        const vouchers = this.getSession(order).vouchers;
        const total = round(lines.reduce((sum, line) => sum + compat.getLinePriceIncl(line), 0));
        let paid = round(total + this._returnedVouchers(order, customer));
        for (const [voucherId, used] of this.appliedVoucherAmounts(order)) {
            const voucher = vouchers.find((v) => v.id === voucherId);
            paid = round(paid - used);
            usage.push(voucher?.partialauthorized ? { id: voucherId, value: used } : { id: voucherId });
        }
        return {
            sale_id: compat.getSaleReference(order),
            total,
            total_paid: paid,
            vouchers_usage: usage,
            products_data: products,
        };
    }

    /**
     * Called when the order is validated. Queues the END_SESSION that registers the sale and sends it
     * without blocking the cashier.
     */
    onOrderValidated(order) {
        const session = this.sessions[order.uuid];
        session?.controller?.abort();
        delete this.sessions[order.uuid];
        const parties = this.saleParties(order);
        if (parties.otherBuyers) {
            this.pos.notification.add(
                _t("Some returned products were bought by another Freedelity customer: their points are not taken back."),
                { type: "warning", sticky: true }
            );
        }
        if (parties.unknownOrigin) {
            this.pos.notification.add(
                _t("The original purchase of some returned products could not be read: their points are not taken back."),
                { type: "warning", sticky: true }
            );
        }
        // The goods decide, not the amount due: empties brought back can make a real sale negative.
        const registered =
            parties.customer &&
            parties.lines.some((line) => line.refunded_orderline_id || compat.getLinePriceIncl(line));
        const identified = registered && order.freedelity_customer_id;
        if (!identified && session?.started) {
            // Anonymous order, only empties, or a refund (it gets its own session): release this one.
            this.client.send({ action: "end_session", id: order.uuid, force: true }).catch(() => {});
        }
        if (!registered) {
            return;
        }
        const payload = this.buildSale(order, parties);
        if (!identified) {
            const origin = this.originOf(parties.lines.find((line) => this.buyerOf(line)));
            payload.customer = parties.customer;
            order.freedelity_customer_id = parties.customer;
            order.freedelity_customer_name = origin.freedelity_customer_name;
        }
        order.freedelity_sync_state = "pending";
        order.freedelity_payload = JSON.stringify(payload);
        this._enqueue(order.uuid, payload, Date.now());
        this.flush();
    }

    // ------------------------------------------------------------------ outbox
    get _outboxKey() {
        return `pos_freedelity.outbox.${this.pos.config.id}`;
    }

    _loadOutbox() {
        try {
            const entries = JSON.parse(window.localStorage.getItem(this._outboxKey) || "[]");
            // A sale is kept until the terminal answers. Only the report of a delivered sale whose
            // order never reached the server is dropped, after a week.
            return entries.filter((entry) => entry.phase === "terminal" || Date.now() - entry.created < 7 * DAY);
        } catch {
            return [];
        }
    }

    _enqueue(uuid, payload, created) {
        this.outbox.push({ uuid, payload, phase: "terminal", busy: 0, maybeDelivered: false, created });
        this._saveOutbox();
    }

    /** Take over the sales another register (or a browser whose data was cleared) did not deliver. */
    async resumePendingSales() {
        try {
            const sales = await this.pos.data.call("pos.order", "freedelity_get_pending_sales", [
                this.pos.config.id,
            ]);
            for (const sale of sales) {
                if (!this.outbox.some((entry) => entry.uuid === sale.uuid)) {
                    this._enqueue(sale.uuid, JSON.parse(sale.payload), sale.created);
                }
            }
        } catch {
            // Odoo server unreachable: tried again later.
        }
        return this.flush();
    }

    _warnOldSales() {
        const old = this.outbox.filter(
            (entry) => entry.phase === "terminal" && Date.now() - entry.created > DAY
        ).length;
        if (old) {
            this.pos.notification.add(
                _t("%s sales have been waiting for the Freedelity terminal for more than a day.", old),
                { type: "warning", sticky: true }
            );
        }
    }

    _saveOutbox() {
        try {
            window.localStorage.setItem(this._outboxKey, JSON.stringify(this.outbox));
        } catch {
            // Storage full or disabled: the queue still lives in memory for this session.
        }
    }

    flush() {
        if (!this._flushing) {
            this._flushing = (async () => {
                for (const entry of [...this.outbox]) {
                    if (!(await this._deliver(entry))) {
                        break; // terminal or server unreachable: retry everything later
                    }
                }
            })().finally(() => {
                this._flushing = null;
            });
        }
        return this._flushing;
    }

    /** Returns false when delivery must be retried later. */
    async _deliver(entry) {
        if (entry.phase === "terminal") {
            const result = await this._sendSale(entry);
            if (!result) {
                return false;
            }
            if (result.later) {
                return true; // stays in the queue, without holding up the next ones
            }
            Object.assign(entry, result, { phase: "report" });
            this._saveOutbox();
            const order = this.pos.models["pos.order"].find((o) => o.uuid === entry.uuid);
            if (order) {
                order.freedelity_sync_state = result.state;
            }
            if (result.state === "error") {
                this.pos.notification.add(
                    _t("Freedelity: the sale %s was not registered. %s", entry.payload.sale_id, result.message),
                    { type: "danger", sticky: true }
                );
            }
        }
        try {
            const reported = await this.pos.data.call("pos.order", "freedelity_set_sync_state", [
                entry.uuid,
                entry.state,
                entry.message || false,
            ]);
            if (!reported) {
                return true; // the order is not on the server yet: keep the entry, try the next one
            }
        } catch {
            return false;
        }
        this.outbox.splice(this.outbox.indexOf(entry), 1);
        this._saveOutbox();
        return true;
    }

    /** The terminal still answers for a session closed by END_SESSION, but not for one it never had. */
    async _saleAlreadyRegistered(uuid) {
        try {
            await this.client.send({ action: "get_customer_details", id: uuid, early: true });
            return true;
        } catch (error) {
            return error instanceof EcrError && error.reason !== "session_not_found";
        }
    }

    /**
     * True while the terminal serves a customer. Terminals older than protocol v4 cannot tell.
     * Session `own` does not count: an interrupted attempt may have left it open.
     */
    async _terminalInUse(own) {
        try {
            const reply = await this.client.send({ action: "get_active_session" });
            return reply.id !== own;
        } catch (error) {
            if (error instanceof EcrError && ["session_not_found", "unsupported"].includes(error.reason)) {
                return false;
            }
            throw error;
        }
    }

    /**
     * Open session `id` for a buyer who is not at the terminal (refund). Returns null when it is ready
     * for END_SESSION, otherwise what _sendSale must return. Ending the session before the terminal
     * has stored the buyer would register the return without customer.
     */
    async _openForBuyer(id, customer) {
        if (await this._terminalInUse(id)) {
            return { later: true };
        }
        await this.client.send({ action: "start_session", id, force_active: false });
        try {
            await this.client.poll(
                { action: "select_customer", id, customer },
                { signal: AbortSignal.timeout(BUYER_TIMEOUT) }
            );
        } catch (error) {
            if (error instanceof EcrTransportError) {
                throw error;
            }
            await this.client.send({ action: "end_session", id, force: true }).catch(() => {});
            // Anything but an unknown customer is temporary, e.g. the terminal has no Internet link.
            return /unknown customer/i.test(error.message)
                ? { state: "error", message: _t("The customer is no longer known to Freedelity.") }
                : { later: true };
        }
        // "success" comes slightly before the terminal stores the buyer: let it complete the session.
        // It may never say so when it has questions for the customer, hence the limit.
        await this.client
            .poll({ action: "get_customer_details", id }, { signal: AbortSignal.timeout(BUYER_SETTLE) })
            .catch((error) => {
                if (error instanceof EcrTransportError) {
                    throw error;
                }
            });
        return null;
    }

    async _sendSale(entry) {
        const { customer, ...sale } = entry.payload;
        // A refund has its own session: the one of its order may have been used by somebody else.
        const id = customer ? `${entry.uuid}-return` : entry.uuid;
        if (customer && !entry.maybeDelivered) {
            try {
                const result = await this._openForBuyer(id, customer);
                if (result) {
                    return result;
                }
            } catch (error) {
                if (error instanceof EcrTransportError) {
                    this.terminalStatus = "offline";
                }
                return null;
            }
        }
        for (;;) {
            try {
                await this.client.send({
                    ...sale,
                    action: "end_session",
                    id,
                    force: entry.busy >= BUSY_RETRIES,
                });
                this.terminalStatus = "online";
                return { state: "done", message: "" };
            } catch (error) {
                if (error instanceof EcrTransportError) {
                    // The request may have reached the terminal before the connection failed.
                    entry.maybeDelivered = true;
                    this.terminalStatus = "offline";
                    this._saveOutbox();
                    return null;
                }
                switch (error.reason) {
                    case "busy":
                        entry.busy++;
                        this._saveOutbox();
                        await sleep(1000);
                        continue;
                    case "session_not_found":
                        // Already registered by a previous attempt whose reply was lost, or by another register?
                        if (entry.maybeDelivered || (await this._saleAlreadyRegistered(id))) {
                            return { state: "done", message: "" };
                        }
                        return { state: "error", message: this.errorMessage(error) };
                    case "unprovisioned":
                        return null;
                    default:
                        return { state: "error", message: this.errorMessage(error) };
                }
            }
        }
    }
}
