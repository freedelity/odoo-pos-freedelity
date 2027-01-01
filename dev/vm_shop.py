"""Demo shop for dev/vm.sh, run in `odoo shell`: a Belgian shop selling drinks, with empties brought back."""
import os

env = globals()['env']
Command = __import__('odoo').Command
company = env.company
company.name = 'Demo Drinks Shop'


def tax(rate):
    return env['account.tax'].search([
        ('company_id', '=', company.id), ('type_tax_use', '=', 'sale'), ('amount', '=', rate),
        ('amount_type', '=', 'percent')], order='sequence, id', limit=1)


def shelf_tax(rate):
    """Belgian shops show prices with VAT included."""
    copy = tax(rate).copy({'name': '%d%% VAT included' % rate})
    copy.price_include_override = 'tax_included'
    return copy


vat21, vat6 = shelf_tax(21), shelf_tax(6)
category = env['pos.category'].create({'name': 'Drinks'})
for name, price, vat, excluded in [
    ('Crate of beer 24 x 25 cl', 24.0, vat21, False),
    ('Crate of sparkling water', 9.0, vat6, False),
    ('Bottle of wine', 12.0, vat21, False),
    ('Orange juice 1 l', 3.5, vat6, False),
    ('Empty crate', 10.0, None, True),
]:
    env['product.product'].create({
        'name': name, 'lst_price': price, 'available_in_pos': True, 'freedelity_excluded': excluded,
        'taxes_id': [Command.set(vat.ids if vat else [])], 'pos_categ_ids': [Command.link(category.id)],
    })


def payment_method(name, code, kind):
    journal = env['account.journal'].create({'name': name, 'code': code, 'type': kind})
    values = {'name': name, 'journal_id': journal.id}
    if env['pos.payment.method']._fields['type'].store:  # since Odoo 20
        values['type'] = kind
    return env['pos.payment.method'].create(values)


voucher_method = payment_method('Freedelity voucher', 'FREED', 'bank')
methods = payment_method('Cash', 'CSHOP', 'cash') + payment_method('Card', 'CARD', 'bank') + voucher_method
config = env['pos.config'].search([('company_id', '=', company.id)], order='id', limit=1)
config = config or env['pos.config'].create({'name': 'Shop'})
config.write({
    'name': 'Shop',
    'freedelity_enabled': True,
    'freedelity_terminal_host': '127.0.0.1',
    'freedelity_terminal_port': int(os.environ['TERMINAL_PORT']),
    'freedelity_voucher_payment_method_id': voucher_method.id,
    'payment_method_ids': [Command.set(methods.ids)],
})
env.ref('base.user_admin').write({
    'email': 'admin@example.com',
    ('group_ids' if 'group_ids' in env['res.users']._fields else 'groups_id'):
        [Command.link(env.ref('point_of_sale.group_pos_manager').id)],
})
env.cr.commit()
print('SHOP READY', config.payment_method_ids.mapped('name'), company.currency_id.name)
