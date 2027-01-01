# Part of pos_freedelity. See LICENSE file for full copyright and licensing details.

from odoo import _, api, fields, models
from odoo.exceptions import UserError, ValidationError


class PosConfig(models.Model):
    _inherit = 'pos.config'

    freedelity_enabled = fields.Boolean(
        string='Freedelity Loyalty',
        help='Identify customers, apply their vouchers and register sales on a Freedelity CustomerScreen terminal. '
             'When enabled, each paid order (reference, totals, vouchers used, and the name, reference, category, quantity and price of each product) is sent to the terminal, which forwards it to Freedelity.')
    freedelity_terminal_host = fields.Char(
        string='Terminal IP Address',
        help='Local IP address of the CustomerScreen terminal, e.g. 192.168.1.50. '
             'The terminal must allow the IP address of the device running the point of sale.')
    freedelity_terminal_port = fields.Integer(string='Terminal Port', default=9005)
    freedelity_voucher_product_id = fields.Many2one(
        'product.product', string='Voucher Product',
        default=lambda self: self.env.ref('pos_freedelity.product_freedelity_voucher', raise_if_not_found=False),
        help='Product used for the discount lines created when a Freedelity voucher is applied.')
    freedelity_voucher_mode = fields.Selection([
        ('discount', 'Discount lines'),
        ('payment', 'Payment method'),
    ], string='Book Vouchers As', default='discount', required=True,
        help='Discount lines: the voucher lowers the sale and its VAT, one line per tax.\n'
             'Payment method: the sale and its VAT stay complete and the voucher pays part of it, '
             'for vouchers that a third party reimburses to the shop. Ask your accountant which one applies.')
    freedelity_voucher_payment_method_id = fields.Many2one(
        'pos.payment.method', string='Voucher Payment Method', ondelete='restrict',
        domain="[('journal_id.type', '=', 'bank'), ('id', 'in', payment_method_ids)]",
        help='Payment method used for the vouchers, e.g. "Freedelity voucher" with its own journal. '
             'It must be one of the payment methods of this point of sale.')
    freedelity_auto_start = fields.Boolean(
        string='Start Identification Automatically',
        help='Open a session on the terminal as soon as a product is added to a new order, '
             'so the customer can identify while the order is being rung up.')

    @api.constrains('freedelity_enabled', 'freedelity_terminal_host', 'freedelity_terminal_port')
    def _check_freedelity_terminal(self):
        for config in self.filtered('freedelity_enabled'):
            if config.freedelity_terminal_port and not 0 < config.freedelity_terminal_port < 65536:
                raise ValidationError(_('The Freedelity terminal port must be between 1 and 65535.'))
            host = (config.freedelity_terminal_host or '').strip()
            if host and ('/' in host or ':' in host.strip('[]') and not host.startswith('[')):
                raise ValidationError(_('Enter only the IP address of the Freedelity terminal, without "http://" or port.'))

    @api.model
    def _freedelity_default_voucher_product_on_install(self):
        # The field default only applies to new configurations: fill the existing ones.
        product = self.env.ref('pos_freedelity.product_freedelity_voucher', raise_if_not_found=False)
        if product:
            self.search([('freedelity_voucher_product_id', '=', False)]).freedelity_voucher_product_id = product

    @api.depends('freedelity_enabled', 'freedelity_voucher_product_id')
    def _compute_local_data_integrity(self):
        # A register only loads the products changed since its last start: have it load the voucher product too.
        return super()._compute_local_data_integrity()

    def open_ui(self):
        for config in self:
            if not config.current_session_id and config.freedelity_enabled:
                if not config.freedelity_terminal_host:
                    raise UserError(_('Set the IP address of the Freedelity terminal in the Point of Sale settings.'))
                if config.freedelity_voucher_mode == 'payment':
                    method = config.freedelity_voucher_payment_method_id
                    if not method or method not in config.payment_method_ids or method.type != 'bank':
                        raise UserError(_('Choose the payment method of the Freedelity vouchers in the Point of Sale settings. '
                                          'It must be a bank payment method of this point of sale.'))
                elif not config.freedelity_voucher_product_id:
                    raise UserError(_('Set the Freedelity voucher product in the Point of Sale settings.'))
        return super().open_ui()

    def _get_special_products(self):
        res = super()._get_special_products()
        default_product = self.env.ref('pos_freedelity.product_freedelity_voucher', raise_if_not_found=False) \
            or self.env['product.product']
        return res | self.env['pos.config'].search([]).mapped('freedelity_voucher_product_id') | default_product
