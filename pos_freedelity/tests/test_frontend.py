# Part of pos_freedelity. See LICENSE file for full copyright and licensing details.

import json
from datetime import timedelta

from odoo import Command, fields
from odoo.tests import tagged

from odoo.addons.point_of_sale.tests.test_frontend import TestPointOfSaleHttpCommon

from .ecr_mock import EcrMockTerminal


@tagged('post_install', '-at_install')
class TestFreedelityUi(TestPointOfSaleHttpCommon):

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.tax_21 = cls.env['account.tax'].create({
            'name': 'VAT 21% incl.',
            'amount_type': 'percent',
            'amount': 21.0,
            'type_tax_use': 'sale',
            'price_include_override': 'tax_included',
        })
        cls.tax_6 = cls.env['account.tax'].create({
            'name': 'VAT 6% incl.',
            'amount_type': 'percent',
            'amount': 6.0,
            'type_tax_use': 'sale',
            'price_include_override': 'tax_included',
        })
        cls.category = cls.env['pos.category'].create({'name': 'Freedelity Shoes'})
        cls.product_a = cls.env['product.product'].create({
            'name': 'Freedelity Sneaker',
            'lst_price': 30.0,
            'default_code': 'SNK-01',
            'barcode': '5410000000017',
            'taxes_id': [Command.set(cls.tax_21.ids)],
            'pos_categ_ids': [Command.set(cls.category.ids)],
            'available_in_pos': True,
        })
        cls.product_b = cls.env['product.product'].create({
            'name': 'Freedelity Book',
            'lst_price': 20.0,
            'taxes_id': [Command.set(cls.tax_6.ids)],
            'available_in_pos': True,
        })

        cls.product_crate = cls.env['product.product'].create({
            'name': 'Freedelity Crate',
            'lst_price': 24.0,
            'taxes_id': [Command.set(cls.tax_21.ids)],
            'available_in_pos': True,
        })
        cls.product_empties = cls.env['product.product'].create({
            'name': 'Freedelity Empties',
            'lst_price': 10.0,
            'taxes_id': [Command.clear()],
            'available_in_pos': True,
            'freedelity_excluded': True,
        })

    def setUp(self):
        super().setUp()
        self.terminal = EcrMockTerminal().start()
        self.addCleanup(self.terminal.stop)
        self.main_pos_config.write({
            'freedelity_enabled': True,
            'freedelity_terminal_host': '127.0.0.1',
            'freedelity_terminal_port': self.terminal.port,
        })

    def _order(self):
        return self.env['pos.order'].search([('config_id', '=', self.main_pos_config.id)], order='id desc', limit=1)

    def test_identify_vouchers_and_sale(self):
        self.terminal.busy_end_sessions = 2
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_identify_and_pay')

        order = self._order()
        self.assertEqual(order.freedelity_customer_id, 7755447)
        self.assertEqual(order.freedelity_customer_name, 'Sophie Lambert')
        self.assertEqual(order.freedelity_points, 120)
        self.assertEqual(order.freedelity_sync_state, 'done')
        self.assertAlmostEqual(order.amount_total, 40.0, places=2)
        voucher_lines = order.lines.filtered('freedelity_voucher_id')
        self.assertEqual(set(voucher_lines.mapped('freedelity_voucher_id')), {501, 502})
        # One discount line per tax group and voucher: the taxable base of each rate is reduced.
        self.assertEqual(len(voucher_lines), 4)
        self.assertEqual(set(voucher_lines.tax_ids.ids), {self.tax_21.id, self.tax_6.id})
        self.assertEqual(set(voucher_lines.mapped('full_product_name')),
                         {'5 EUR welcome voucher', '10% birthday voucher'})

        self.assertEqual(len(self.terminal.end_sessions), 1)
        sale = self.terminal.end_sessions[0]
        self.assertEqual(sale['id'], order.uuid)
        self.assertEqual(sale['sale_id'], order.pos_reference)
        self.assertFalse(sale['force'])
        self.assertAlmostEqual(sale['total'], 50.0, places=2)
        self.assertAlmostEqual(sale['total_paid'], 40.0, places=2)
        self.assertEqual(sorted(v['id'] for v in sale['vouchers_usage']), [501, 502])
        products = {p['name']: p for p in sale['products_data']}
        self.assertEqual(products['Freedelity Sneaker'], {
            'name': 'Freedelity Sneaker', 'ref': 'SNK-01', 'ean': '5410000000017',
            'cat': 'Freedelity Shoes', 'catref': str(self.category.id),
            'quantity': 1, 'price': 30.0, 'promotion': False,
        })
        self.assertEqual(products['Freedelity Book']['ref'], str(self.product_b.id))
        busy = [c for c in self.terminal.commands if c['action'] == 'end_session']
        self.assertEqual(len(busy), 3, 'two busy answers, then the unforced END_SESSION succeeds')

    def test_terminal_offline_sale_is_queued(self):
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_offline_queue')
        order = self._order()
        self.assertEqual(order.freedelity_sync_state, 'done')
        self.assertEqual(len(self.terminal.end_sessions), 1)
        self.assertEqual(self.terminal.end_sessions[0]['sale_id'], order.pos_reference)
        self.assertEqual(self.terminal.end_sessions[0]['vouchers_usage'], [])

    def test_search_customer_and_delete_order(self):
        self.terminal.identify = False
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_search_and_delete')
        actions = [c['action'] for c in self.terminal.commands]
        self.assertIn('search_customer', actions)
        self.assertIn('select_customer', actions)
        # The deleted order closes its terminal session without registering a sale.
        self.assertEqual(len(self.terminal.end_sessions), 1)
        self.assertNotIn('sale_id', self.terminal.end_sessions[0])

    def test_auto_start(self):
        self.main_pos_config.freedelity_auto_start = True
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_auto_start')
        self.assertEqual(self._order().freedelity_customer_id, 7755447)

    def _book_vouchers_as_payment(self):
        journal = self.env['account.journal'].create({
            'name': 'Freedelity vouchers', 'code': 'FREED', 'type': 'bank',
            'company_id': self.main_pos_config.company_id.id,
        })
        method = self.env['pos.payment.method'].create({
            'name': 'Freedelity voucher', 'type': 'bank', 'journal_id': journal.id})
        self.main_pos_config.write({
            'payment_method_ids': [Command.link(method.id)],
            'freedelity_voucher_mode': 'payment',
            'freedelity_voucher_payment_method_id': method.id,
        })
        return method

    def test_voucher_as_payment(self):
        method = self._book_vouchers_as_payment()
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_voucher_as_payment')
        order = self._order()
        # The sale and its VAT are complete, the vouchers only pay a part of it.
        self.assertAlmostEqual(order.amount_total, 50.0, places=2)
        self.assertAlmostEqual(order.amount_tax, 30 - 30 / 1.21 + 20 - 20 / 1.06, places=2)
        self.assertFalse(order.lines.filtered('freedelity_voucher_id'))
        vouchers = order.payment_ids.filtered('freedelity_voucher_id')
        self.assertEqual(vouchers.payment_method_id, method)
        self.assertEqual({p.freedelity_voucher_id: p.amount for p in vouchers}, {501: 5.0, 502: 5.0})
        self.assertAlmostEqual(sum((order.payment_ids - vouchers).mapped('amount')), 40.0, places=2)

        sale = self.terminal.end_sessions[0]
        self.assertAlmostEqual(sale['total'], 50.0, places=2)
        self.assertAlmostEqual(sale['total_paid'], 40.0, places=2)
        self.assertEqual(sorted(v['id'] for v in sale['vouchers_usage']), [501, 502])

        # Accounting: the amount to claim is booked on the journal of the voucher method.
        session = order.session_id
        cash = (order.payment_ids - vouchers).payment_method_id
        session.close_session_from_ui({cash.id: session.opening_balance + 40.0})
        self.assertEqual(session.state, 'closed')
        payments = self.env['account.payment'].search([('pos_session_id', '=', session.id)])
        self.assertEqual(payments.journal_id, method.journal_id)
        self.assertAlmostEqual(sum(payments.mapped('amount')), 10.0, places=2)
        sales = session.move_ids.line_ids.filtered('tax_ids')  # taxable base lines
        self.assertAlmostEqual(-sum(sales.mapped('balance')), 30 / 1.21 + 20 / 1.06, places=2)

    def test_voucher_method_by_hand(self):
        self._book_vouchers_as_payment()
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_voucher_method_by_hand')
        self.assertFalse(self.terminal.end_sessions)

    def test_empties_are_not_goods(self):
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_empties')
        order = self._order()
        voucher_lines = order.lines.filtered('freedelity_voucher_id')
        # 5 EUR, not 5 / 14 * 24 = 8.57, and only on the VAT rate of the goods.
        self.assertEqual(voucher_lines.mapped('price_subtotal_incl'), [-5.0])
        self.assertEqual(voucher_lines.tax_ids, self.tax_21)
        sale = self.terminal.end_sessions[0]
        self.assertAlmostEqual(sale['total'], 24.0, places=2)
        self.assertAlmostEqual(sale['total_paid'], 19.0, places=2)
        self.assertEqual([p['name'] for p in sale['products_data']], ['Freedelity Crate'])

    def test_empties_with_voucher_as_payment(self):
        self._book_vouchers_as_payment()
        self.terminal.vouchers[0].update({'value': 5.0, 'minpurchase': 20.0})
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_empties_payment')
        order = self._order()
        self.assertAlmostEqual(order.amount_total, 14.0, places=2)
        self.assertEqual(order.payment_ids.filtered('freedelity_voucher_id').mapped('amount'), [5.0])
        self.assertAlmostEqual(self.terminal.end_sessions[0]['total'], 24.0, places=2)
        self.assertAlmostEqual(self.terminal.end_sessions[0]['total_paid'], 19.0, places=2)

    def test_empties_worth_more_than_the_goods(self):
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_empties_negative_total')
        self.assertAlmostEqual(self._order().amount_total, -6.0, places=2)
        sale = self.terminal.end_sessions[0]
        self.assertAlmostEqual(sale['total'], 24.0, places=2)
        self.assertAlmostEqual(sale['total_paid'], 24.0, places=2)

    def test_goods_brought_back_take_no_voucher(self):
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_returned_goods')
        voucher_lines = self._order().lines.filtered('freedelity_voucher_id')
        self.assertEqual(voucher_lines.mapped('price_subtotal_incl'), [-5.0])
        self.assertEqual(voucher_lines.tax_ids, self.tax_21)

    def test_order_changed_after_voucher(self):
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_order_changed')
        # 10% of 50, not of the 30 EUR the order was worth when the voucher was ticked.
        self.assertAlmostEqual(self._order().amount_total, 45.0, places=2)

    def test_resume_sales_of_another_register(self):
        self.main_pos_config.with_user(self.pos_user).open_ui()
        Order = self.env['pos.order']
        orders = Order
        for uuid in ('left-behind', 'sent-twice', 'lost'):
            orders |= Order.create({
                'session_id': self.main_pos_config.current_session_id.id,
                'uuid': uuid,
                'date_order': fields.Datetime.now() - timedelta(days=10),
                'amount_total': 30, 'amount_tax': 0, 'amount_paid': 30, 'amount_return': 0,
                'freedelity_sync_state': 'pending',
                'freedelity_payload': json.dumps({'sale_id': uuid, 'total': 30, 'total_paid': 30}),
            })
        customer = self.terminal.customer
        self.terminal.sessions = {'left-behind': {'customer': customer}, '-sent-twice': {'customer': customer}}
        self.start_pos_tour('pos_freedelity_resume')
        self.assertEqual(orders.mapped('freedelity_sync_state'), ['done', 'done', 'error'])
        self.assertFalse(orders[0].freedelity_payload)
        self.assertEqual([s['sale_id'] for s in self.terminal.end_sessions], ['left-behind'])

    def _check_refund(self, total, paid):
        """The last sale took the points of `total` back from the buyer, in a session of its own."""
        refund = self._order()
        self.assertTrue(refund.lines.refunded_orderline_id)
        self.assertEqual(refund.freedelity_customer_id, 7755447)
        self.assertEqual(refund.freedelity_customer_name, 'Sophie Lambert')
        self.assertEqual(refund.freedelity_sync_state, 'done')
        sale = self.terminal.end_sessions[-1]
        self.assertEqual(self.terminal.sale_customers[-1], 7755447)
        self.assertEqual(sale['id'], refund.uuid + '-return')
        self.assertEqual(sale['sale_id'], refund.pos_reference)
        self.assertNotIn('customer', sale)
        self.assertAlmostEqual(sale['total'], total, places=2)
        self.assertAlmostEqual(sale['total_paid'], paid, places=2)
        self.assertEqual(sale['vouchers_usage'], [])
        self.assertEqual([(p['ref'], p['quantity'], p['price']) for p in sale['products_data']], [('SNK-01', -1, 30)])

    def test_refund_takes_points_back(self):
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_refund')
        self.assertEqual(len(self.terminal.end_sessions), 2)
        # The voucher has one line per VAT rate: the one of the returned sneaker is 3 EUR.
        self._check_refund(-30, -27)

    def test_refund_on_voucher_method(self):
        self._book_vouchers_as_payment()
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_refund_voucher_payment')
        self._check_refund(-30, 0)  # no money went back to the customer

    def test_refund_waits_for_terminal_and_platform(self):
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_refund_delayed')
        sales = [sale for sale in self.terminal.end_sessions if 'sale_id' in sale]
        self.assertEqual(len(sales), 2)
        self._check_refund(-30, -30)

    def test_refund_after_page_reload(self):
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_refund_reload')
        self._check_refund(-30, -30)

    def test_refund_of_anonymous_purchase(self):
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_refund_anonymous')
        self.assertFalse(self._order().freedelity_sync_state)
        self.assertFalse([sale for sale in self.terminal.end_sessions if 'sale_id' in sale])

    def test_refund_for_somebody_else(self):
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_refund_somebody_else')
        self.assertEqual(len([sale for sale in self.terminal.end_sessions if 'sale_id' in sale]), 1)

    def test_refund_for_deleted_customer(self):
        self.terminal.search_results = []  # the platform does not know the buyer any more
        self.main_pos_config.with_user(self.pos_user).open_ui()
        self.start_pos_tour('pos_freedelity_refund')
        self.assertEqual(self._order().freedelity_sync_state, 'error')
        # Never registered without its customer.
        self.assertEqual(len([sale for sale in self.terminal.end_sessions if 'sale_id' in sale]), 1)
