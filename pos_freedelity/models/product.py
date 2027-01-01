# Part of pos_freedelity. See LICENSE file for full copyright and licensing details.

from odoo import api, fields, models


class ProductTemplate(models.Model):
    _inherit = 'product.template'

    freedelity_excluded = fields.Boolean(
        string='Excluded from Freedelity',
        help='For empties, deposits and other products that are not a purchase: they earn no points, do not count '
             'for the minimum purchase or the percentage of a voucher, and are not sent to Freedelity.')


class ProductProduct(models.Model):
    _inherit = 'product.product'

    @api.model
    def _load_pos_data_fields(self, config_id):
        return super()._load_pos_data_fields(config_id) + ['freedelity_excluded']
