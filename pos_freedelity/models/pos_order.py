# Part of pos_freedelity. See LICENSE file for full copyright and licensing details.

from datetime import timedelta

from odoo import api, fields, models

# A register sends its own sales within seconds: leave them to it before another one takes over.
RESUME_DELAY = timedelta(minutes=5)


class PosOrder(models.Model):
    _inherit = 'pos.order'

    freedelity_customer_id = fields.Integer(string='Freedelity Customer ID', readonly=True, copy=False)
    freedelity_customer_name = fields.Char(string='Freedelity Customer', readonly=True, copy=False)
    freedelity_points = fields.Integer(
        string='Freedelity Points', readonly=True, copy=False,
        help='Points balance of the customer when they identified, before this sale.')
    freedelity_sync_state = fields.Selection([
        ('pending', 'Waiting for terminal'),
        ('done', 'Sent to terminal'),
        ('error', 'Error'),
    ], string='Freedelity Status', readonly=True, copy=False, index='btree_not_null')
    freedelity_sync_message = fields.Char(string='Freedelity Message', readonly=True, copy=False)
    freedelity_data = fields.Text(
        string='Freedelity Data', readonly=True, copy=False,
        help='Technical: JSON with the vouchers offered by the terminal for this order.')
    freedelity_payload = fields.Text(
        string='Freedelity Sale', readonly=True, copy=False,
        help='Technical: JSON of the sale the terminal has not acknowledged yet, so that any register '
             'of this point of sale can send it.')

    @api.model
    def freedelity_set_sync_state(self, uuid, state, message=False):
        """Called by the point of sale once the terminal acknowledged (or refused) the sale.

        Returns False when the order is not on the server yet, so the POS retries later.
        """
        if state not in ('done', 'error'):
            return False
        order = self.search([('uuid', '=', uuid)], limit=1)
        if not order:
            return False
        vals = {'freedelity_sync_state': state, 'freedelity_sync_message': message or False}
        if state == 'done':
            vals['freedelity_payload'] = False
        order.sudo().write(vals)
        return True

    @api.model
    def freedelity_get_pending_sales(self, config_id):
        """Sales of this point of sale that no register has delivered to the terminal yet."""
        orders = self.search([
            ('config_id', '=', config_id),
            ('freedelity_sync_state', '=', 'pending'),
            ('freedelity_payload', '!=', False),
            ('date_order', '<', fields.Datetime.now() - RESUME_DELAY),
        ], order='id')
        return [{
            'uuid': order.uuid,
            'payload': order.freedelity_payload,
            'created': int(order.date_order.timestamp() * 1000),
        } for order in orders]


class PosOrderLine(models.Model):
    _inherit = 'pos.order.line'

    freedelity_voucher_id = fields.Integer(string='Freedelity Voucher ID', readonly=True, copy=False)

    @api.model
    def _load_pos_data_fields(self, config_id):
        return super()._load_pos_data_fields(config_id) + ['freedelity_voucher_id']


class PosPayment(models.Model):
    _inherit = 'pos.payment'

    freedelity_voucher_id = fields.Integer(string='Freedelity Voucher ID', readonly=True, copy=False)
