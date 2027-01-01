import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { PaymentScreen } from "@point_of_sale/app/screens/payment_screen/payment_screen";

patch(PaymentScreen.prototype, {
    async _isOrderValid() {
        const blocker = this.pos.freedelity?.validationBlocker(this.currentOrder);
        if (blocker) {
            this.dialog.add(AlertDialog, { title: _t("Freedelity vouchers"), body: blocker });
            return false;
        }
        await this.pos.freedelity?.loadOrigins(this.currentOrder);
        return super._isOrderValid(...arguments);
    },
    async _finalizeValidation() {
        // The order is final from here on: queue its sale for the terminal before it is synced,
        // so the pending state travels with the order to the server.
        this.pos.freedelity?.onOrderValidated(this.currentOrder);
        const result = await super._finalizeValidation(...arguments);
        // The order is now on the server (unless offline): report the terminal's answer right away.
        this.pos.freedelity?.flush();
        return result;
    },
});
