/**
 * Odoo 18.0 adapter. Everything that differs between Odoo versions (import paths, snake_case vs
 * camelCase model API) goes through this file, so the rest of the module is identical on every branch.
 */
import { accountTaxHelpers } from "@account/helpers/account_tax";

export { PosStore } from "@point_of_sale/app/store/pos_store";
export { usePos } from "@point_of_sale/app/store/pos_hook";
export { ask } from "@point_of_sale/app/store/make_awaitable_dialog";

export const getOrder = (pos) => pos.get_order();
// The reference stored as pos_reference on the server, e.g. "Order 00003-001-0001".
export const getSaleReference = (order) => order.name || order.pos_reference || order.uuid;
export const getLines = (order) => order.get_orderlines();
export const getOrderTotal = (order) => order.get_total_with_tax();
export const isRefundOrder = (order) => order._isRefundOrder();
export const getLineQty = (line) => line.get_quantity();
export const getLinePriceIncl = (line) => line.get_price_with_tax();
export const getLineDiscount = (line) => line.get_discount();
export const getLineName = (line) => line.get_full_product_name();
export const linesGroupedByTax = (order) => order.get_orderlines_grouped_by_tax_ids();
export const baseAmount = (order, lines) => order.calculate_base_amount(lines);
export const getPayments = (order) => order.payment_ids;
export const getPaymentAmount = (payment) => payment.get_amount();
export const removePayment = (order, payment) => order.remove_paymentline(payment);
export const canBeDiscounted = (tax) => accountTaxHelpers.can_be_discounted(tax);
export const removeLine = (order, line) => order.removeOrderline(line);
export const formatCurrency = (pos, amount) => pos.env.utils.formatCurrency(amount);

export const addVoucherPayment = (order, method, amount, voucherId) => {
    const payment = order.add_paymentline(method);
    if (!payment) {
        return null;
    }
    payment.set_amount(amount);
    payment.freedelity_voucher_id = voucherId;
    return payment;
};

export const addDiscountLine = async (pos, order, { product, priceUnit, taxes, name, voucherId }) => {
    const line = await pos.addLineToOrder(
        {
            product_id: product,
            price_unit: priceUnit,
            qty: 1,
            tax_ids: [["link", ...taxes]],
            freedelity_voucher_id: voucherId,
        },
        order,
        { merge: false },
        false
    );
    // addLineToOrder resets the name to the product's: show the voucher instead.
    if (line) {
        line.full_product_name = name;
    }
    return line;
};
