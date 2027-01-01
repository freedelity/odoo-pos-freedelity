import { patch } from "@web/core/utils/patch";
import { PosOrderline } from "@point_of_sale/app/models/pos_order_line";

patch(PosOrderline.prototype, {
    setFullProductName() {
        // A voucher line is named after its voucher; keep that name when the line is reloaded.
        if (this.freedelity_voucher_id && this.full_product_name) {
            return;
        }
        return super.setFullProductName(...arguments);
    },
    get orderDisplayProductName() {
        const displayed = super.orderDisplayProductName;
        return this.freedelity_voucher_id && this.full_product_name
            ? { ...displayed, name: this.full_product_name }
            : displayed;
    },
});
