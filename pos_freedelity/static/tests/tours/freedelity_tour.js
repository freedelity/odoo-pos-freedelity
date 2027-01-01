import * as ProductScreen from "@point_of_sale/../tests/pos/tours/utils/product_screen_util";
import * as PaymentScreen from "@point_of_sale/../tests/pos/tours/utils/payment_screen_util";
import * as FeedbackScreen from "@point_of_sale/../tests/pos/tours/utils/feedback_screen_util";
import * as Dialog from "@point_of_sale/../tests/generic_helpers/dialog_util";
import * as TicketScreen from "@point_of_sale/../tests/pos/tours/utils/ticket_screen_util";
import * as Chrome from "@point_of_sale/../tests/pos/tours/utils/chrome_util";
import { registry } from "@web/core/registry";

const openFreedelity = () => [
    {
        content: "open the Freedelity dialog",
        trigger: ".o_freedelity_button",
        run: "click",
    },
];

const customerIdentified = () => [
    {
        content: "the customer identified on the terminal",
        trigger: ".o_freedelity_customer:contains('Sophie Lambert')",
    },
    {
        content: "points are displayed",
        trigger: ".o_freedelity_points:contains('120')",
    },
];

const tickVoucher = (name) => [
    {
        content: `tick voucher ${name}`,
        trigger: `.o_freedelity_voucher:contains('${name}') input`,
        run: "click",
    },
];

const terminalControl = (changes) => [
    {
        content: `fake terminal: ${JSON.stringify(changes)}`,
        trigger: "body",
        run: async () => {
            const port = window.posmodel.config.freedelity_terminal_port;
            await fetch(`http://127.0.0.1:${port}/mock/control`, {
                method: "POST",
                body: JSON.stringify(changes),
            });
        },
    },
];

const outboxFlushed = () => [
    {
        content: "the sale reached the terminal and its state was reported to the server",
        trigger: "body",
        run: async () => {
            const freedelity = window.posmodel.freedelity;
            for (let i = 0; i < 150 && freedelity.outbox.length; i++) {
                await freedelity.flush();
                await new Promise((resolve) => setTimeout(resolve, 200));
            }
            if (freedelity.outbox.length) {
                throw new Error("Freedelity outbox not flushed");
            }
        },
    },
];

const outboxFilledThenFlushed = () => [
    {
        content: "the sales left by another register are sent",
        trigger: "body",
        run: async () => {
            await window.posmodel.freedelity.resumePendingSales();
            if (window.posmodel.freedelity.outbox.length) {
                throw new Error("Freedelity outbox not flushed");
            }
        },
    },
];

const payCash = () => [
    ProductScreen.clickPayButton(),
    PaymentScreen.clickPaymentMethod("Cash"),
    PaymentScreen.clickValidate(),
    FeedbackScreen.isShown(),
].flat();

registry.category("web_tour.tours").add("pos_freedelity_identify_and_pay", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            ProductScreen.clickDisplayedProduct("Freedelity Book"),
            ProductScreen.totalAmountIs("50.00"),
            openFreedelity(),
            customerIdentified(),
            {
                content: "the voucher needing 100 EUR of purchase is disabled",
                trigger: ".o_freedelity_voucher:contains('min. 100') input:disabled",
            },
            tickVoucher("5 EUR welcome voucher"),
            tickVoucher("10% birthday voucher"),
            {
                content: "apply the vouchers",
                trigger: ".o_freedelity_apply",
                run: "click",
            },
            ProductScreen.totalAmountIs("40.00"),
            {
                content: "the button shows the customer",
                trigger: ".o_freedelity_button:contains('Sophie Lambert')",
            },
            payCash(),
            {
                content: "the receipt shows the vouchers by name",
                trigger: ".feedback-screen",
                // Odoo 20 does not display the receipt any more: render it like the printer does.
                run: async () => {
                    const printer = window.posmodel.ticketPrinter;
                    const iframe = await printer.generateIframe(
                        "point_of_sale.pos_order_receipt",
                        printer.getOrderReceiptData(window.posmodel.getOrder(), {})
                    );
                    const receipt = iframe.contentDocument.getElementById("pos-receipt").textContent;
                    for (const name of ["5 EUR welcome voucher", "10% birthday voucher"]) {
                        if (!receipt.includes(name)) {
                            throw new Error(`${name} is not on the receipt`);
                        }
                    }
                },
            },
            outboxFlushed(),
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_offline_queue", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            openFreedelity(),
            customerIdentified(),
            {
                content: "close the dialog without voucher",
                trigger: ".modal-footer .btn-secondary",
                run: "click",
            },
            terminalControl({ offline: true }),
            payCash(),
            FeedbackScreen.clickNextOrder(),
            {
                content: "the sale waits for the terminal",
                trigger: ".o_freedelity_pending:contains('1')",
            },
            terminalControl({ offline: false }),
            outboxFlushed(),
            {
                content: "nothing waits for the terminal any more",
                trigger: ".o_freedelity_button:not(:has(.o_freedelity_pending))",
            },
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_search_and_delete", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            openFreedelity(),
            {
                content: "waiting for the customer",
                trigger: ".o_freedelity_waiting",
            },
            {
                content: "open the search",
                trigger: ".o_freedelity_search_toggle",
                run: "click",
            },
            {
                content: "type a name",
                trigger: ".o_freedelity_pattern",
                run: "edit Lambert",
            },
            {
                content: "search",
                trigger: ".o_freedelity_search_button",
                run: "click",
            },
            {
                content: "pick the customer",
                trigger: ".o_freedelity_result:contains('Sophie Lambert')",
                run: "click",
            },
            customerIdentified(),
            {
                content: "close the dialog",
                trigger: ".modal-footer .btn-secondary",
                run: "click",
            },
            {
                content: "delete the order",
                trigger: "body",
                run: () => {
                    window.posmodel.onDeleteOrder(window.posmodel.getOrder());
                },
            },
            Dialog.confirm(),
            {
                content: "the terminal session was closed",
                trigger: "body",
                run: async () => {
                    const port = window.posmodel.config.freedelity_terminal_port;
                    for (let i = 0; i < 50; i++) {
                        const response = await fetch(`http://127.0.0.1:${port}/mock/control`, {
                            method: "POST",
                            body: "{}",
                        });
                        if ((await response.json()).end_sessions) {
                            return;
                        }
                        await new Promise((resolve) => setTimeout(resolve, 200));
                    }
                    throw new Error("The terminal session was not closed");
                },
            },
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_auto_start", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            {
                content: "the customer identified without opening the dialog",
                trigger: ".o_freedelity_button:contains('Sophie Lambert')",
            },
            payCash(),
            outboxFlushed(),
        ].flat(),
});

/** Change the quantity of the selected line, e.g. -1 for a crate of empties brought back. */
const setQuantity = (quantity) => [
    {
        content: `set the quantity to ${quantity}`,
        trigger: "body",
        run: () => {
            window.posmodel.getOrder().getSelectedOrderline().setQuantity(quantity);
        },
    },
];

const applyVouchers = (...names) =>
    [
        openFreedelity(),
        customerIdentified(),
        ...names.map((name) => tickVoucher(name)),
        {
            content: "apply the vouchers",
            trigger: ".o_freedelity_apply",
            run: "click",
        },
    ].flat();

registry.category("web_tour.tours").add("pos_freedelity_voucher_as_payment", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            ProductScreen.clickDisplayedProduct("Freedelity Book"),
            applyVouchers("5 EUR welcome voucher", "10% birthday voucher"),
            ProductScreen.totalAmountIs("50.00"),
            ProductScreen.clickPayButton(),
            PaymentScreen.clickPaymentMethod("Cash"),
            {
                content: "cash pays what the vouchers leave",
                trigger: ".paymentline.selected:contains('Cash'):contains('40.00')",
            },
            PaymentScreen.clickValidate(),
            FeedbackScreen.isShown(),
            outboxFlushed(),
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_voucher_method_by_hand", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            ProductScreen.clickPayButton(),
            PaymentScreen.clickPaymentMethod("Freedelity voucher"),
            PaymentScreen.clickValidate(),
            {
                content: "a voucher payment without a voucher is refused",
                trigger: ".modal-body:contains('use the Freedelity button')",
            },
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_empties", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Crate"),
            ProductScreen.clickDisplayedProduct("Freedelity Empties"),
            setQuantity(-1),
            ProductScreen.totalAmountIs("14.00"),
            applyVouchers("5 EUR welcome voucher"),
            ProductScreen.totalAmountIs("9.00"),
            {
                content: "the order shows the voucher by name",
                trigger: ".orderline:contains('5 EUR welcome voucher')",
            },
            payCash(),
            outboxFlushed(),
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_empties_negative_total", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Crate"),
            ProductScreen.clickDisplayedProduct("Freedelity Empties"),
            setQuantity(-3),
            ProductScreen.totalAmountIs("-6.00"),
            openFreedelity(),
            customerIdentified(),
            {
                content: "close the dialog without voucher",
                trigger: ".modal-footer .btn-secondary",
                run: "click",
            },
            payCash(),
            outboxFlushed(),
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_returned_goods", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            ProductScreen.clickDisplayedProduct("Freedelity Book"),
            setQuantity(-1),
            applyVouchers("5 EUR welcome voucher"),
            ProductScreen.totalAmountIs("5.00"),
            payCash(),
            outboxFlushed(),
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_order_changed", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            applyVouchers("10% birthday voucher"),
            ProductScreen.totalAmountIs("27.00"),
            ProductScreen.clickDisplayedProduct("Freedelity Book"),
            payCash(),
            outboxFlushed(),
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_resume", {
    steps: () => [Chrome.startPoS(), Dialog.confirm("Open Register"), outboxFilledThenFlushed()].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_empties_payment", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Crate"),
            ProductScreen.clickDisplayedProduct("Freedelity Empties"),
            setQuantity(-1),
            applyVouchers("5 EUR welcome voucher"),
            ProductScreen.totalAmountIs("14.00"),
            payCash(),
            outboxFlushed(),
        ].flat(),
});

/** From the receipt of a sale of `price`: refund the lines named `names`, up to the payment screen. */
const refund = (price, ...names) =>
    [
        FeedbackScreen.clickNextOrder(),
        ProductScreen.clickRefund(),
        TicketScreen.selectOrderByPrice(price),
        ...names.map((name) => [
            {
                content: `select ${name}`,
                trigger: `.ticket-screen .orderline:contains('${name}')`,
                run: "click",
            },
            {
                // Odoo 20 already counts one when the clicked line was the selected one, and then
                // selects the next line by itself: press "1" only when it is still needed.
                content: `refund one ${name}`,
                trigger: ".ticket-screen .numpad button[value='1']",
                run: async () => {
                    const marked = () =>
                        window.posmodel.linesToRefund.some(
                            (detail) => detail.qty === 1 && detail.line.full_product_name.includes(name)
                        );
                    if (!marked()) {
                        document.querySelector(".ticket-screen .numpad button[value='1']").click();
                    }
                    for (let i = 0; i < 50 && !marked(); i++) {
                        await new Promise((resolve) => setTimeout(resolve, 100));
                    }
                    if (!marked()) {
                        throw new Error(`${name} is not marked for refund`);
                    }
                },
            },
        ]),
        TicketScreen.confirmRefund(),
        {
            content: "the refund is ready to be paid",
            trigger: "body",
            run: async () => {
                for (let i = 0; i < 50; i++) {
                    const order = window.posmodel.getOrder();
                    if (order?.lines.some((line) => line.refunded_orderline_id)) {
                        return;
                    }
                    await new Promise((resolve) => setTimeout(resolve, 100));
                }
                throw new Error("No refund order");
            },
        },
    ].flat(Infinity);

const payRefund = (method = "Cash") =>
    [
        {
            content: "go to the payment screen when the refund did not open it",
            trigger: "body",
            run: () => {
                if (!document.querySelector(".payment-screen")) {
                    return window.posmodel.pay();
                }
            },
        },
        PaymentScreen.clickPaymentMethod(method),
        PaymentScreen.clickValidate(),
        FeedbackScreen.isShown(),
    ].flat();

const identifyOnly = () => [
    openFreedelity(),
    customerIdentified(),
    {
        content: "close the dialog without voucher",
        trigger: ".modal-footer .btn-secondary",
        run: "click",
    },
].flat();

registry.category("web_tour.tours").add("pos_freedelity_refund", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            ProductScreen.clickDisplayedProduct("Freedelity Book"),
            applyVouchers("10% birthday voucher"),
            ProductScreen.totalAmountIs("45.00"),
            payCash(),
            outboxFlushed(),
            refund("45.00", "Freedelity Sneaker", "10% birthday voucher"),
            payRefund(),
            outboxFlushed(),
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_refund_voucher_payment", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            identifyOnly(),
            payCash(),
            outboxFlushed(),
            refund("30.00", "Freedelity Sneaker"),
            payRefund("Freedelity voucher"),
            outboxFlushed(),
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_refund_delayed", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            identifyOnly(),
            payCash(),
            outboxFlushed(),
            refund("30.00", "Freedelity Sneaker"),
            terminalControl({ active_session: "somebody-else" }),
            payRefund(),
            {
                content: "the refund waits while the terminal is used, then while the platform is unreachable",
                trigger: "body",
                run: async () => {
                    const freedelity = window.posmodel.freedelity;
                    const control = (changes) =>
                        fetch(`http://127.0.0.1:${window.posmodel.config.freedelity_terminal_port}/mock/control`, {
                            method: "POST",
                            body: JSON.stringify(changes),
                        });
                    const own = `${freedelity.outbox[0].uuid}-return`;
                    // The last one: the attempt was interrupted and left its own session open.
                    for (const changes of [
                        {},
                        { active_session: null, platform_offline: true },
                        { active_session: own },
                    ]) {
                        await control(changes);
                        await freedelity.flush();
                        await freedelity.flush();
                        if (freedelity.pendingCount !== 1) {
                            throw new Error("The refund does not wait");
                        }
                    }
                    await control({ platform_offline: false });
                },
            },
            outboxFlushed(),
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_refund_anonymous", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            payCash(),
            refund("30.00", "Freedelity Sneaker"),
            payRefund(),
            outboxFlushed(),
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_refund_somebody_else", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            identifyOnly(),
            payCash(),
            outboxFlushed(),
            refund("30.00", "Freedelity Sneaker"),
            {
                content: "another customer identified for the refund",
                trigger: "body",
                run: () => {
                    window.posmodel.getOrder().freedelity_customer_id = 42;
                },
            },
            payRefund(),
            {
                content: "the cashier is warned",
                trigger: ".o_notification:contains('another Freedelity customer')",
            },
            outboxFlushed(),
        ].flat(),
});

registry.category("web_tour.tours").add("pos_freedelity_refund_reload", {
    steps: () =>
        [
            Chrome.startPoS(),
            Dialog.confirm("Open Register"),
            ProductScreen.clickDisplayedProduct("Freedelity Sneaker"),
            identifyOnly(),
            payCash(),
            outboxFlushed(),
            refund("30.00", "Freedelity Sneaker"),
            {
                content: "reload the page",
                trigger: "body",
                run: async () => {
                    await new Promise((resolve) => setTimeout(resolve, 1500)); // the browser stores the order
                    window.location.reload();
                },
                expectUnloadPage: true,
            },
            {
                content: "the register is back with its refund",
                trigger: ".pos .pos-content, .pos .product-screen, .pos .payment-screen",
                run: async () => {
                    for (let i = 0; i < 100; i++) {
                        const pos = window.posmodel;
                        const order = pos?.models["pos.order"].find(
                            (o) => !o.finalized && o.lines.some((line) => line.refunded_orderline_id)
                        );
                        if (order && pos.freedelity) {
                            pos.selectedOrderUuid = order.uuid;
                            return;
                        }
                        await new Promise((resolve) => setTimeout(resolve, 100));
                    }
                    throw new Error("The refund is lost");
                },
            },
            payRefund(),
            outboxFlushed(),
        ].flat(),
});
