# Freedelity Loyalty for Point of Sale (Odoo 20.0)

Odoo addon `pos_freedelity`: the Odoo point of sale drives a Freedelity **CustomerScreen** terminal over the
ECR protocol (v3, HTTP framing) to identify loyalty customers, redeem their vouchers and register their sales.

One branch per Odoo version: `18.0`, `19.0`, `20.0`. This branch: **20.0**.

## How it works

- The POS **browser** talks to the terminal directly: `POST http://<terminal-ip>:9005/ecr_command` (the Odoo
  server is not involved, so Odoo.sh works). Requests are sent with `targetAddressSpace: "local"` for Chrome's
  Local Network Access: the browser asks once to allow local network access.
- One terminal session per order, keyed by the order `uuid`: `start_session` → `select_session` →
  `get_customer_details` (polled) → `get_vouchers` (polled). Customer search uses `search_customer` /
  `select_customer`.
- Vouchers are booked in one of two ways (setting *Book Vouchers As*):
  - **Discount lines** (default): one line per tax group on the voucher product, in proportion to the goods of that
    group, so the VAT base of every rate is reduced. Groups with a negative total (goods brought back) take no part.
  - **Payment method**: each voucher is a payment (`pos.payment.freedelity_voucher_id`), the sale and its VAT stay
    complete. For vouchers a third party reimburses to the shop. Give the method its own journal: that is where the
    amount to claim is found. Never more than the goods or the amount due.
- Products marked **Excluded from Freedelity** (empties, deposits) are left out of everything: points, minimum purchase,
  percentage vouchers, VAT split and `products_data`.
- Vouchers are checked again when going to the payment screen and at validation, in case the order changed.
- When the order is paid, an `end_session` with `sale_id` (order reference), `total` (goods, before
  vouchers), `total_paid`, `vouchers_usage` and `products_data` is written to a persistent outbox
  (`localStorage`) and delivered in the background: retried on `busy` (forced after 10 s), on network errors
  (every 30 s and when the connection comes back). The sale is also stored on the order
  (`freedelity_payload`) until it is delivered: another register of the same point of sale, or the same one after its
  browser data was cleared, takes it over (at start and every 10 min, for orders older than 5 min). The result is
  stored on the order (`freedelity_sync_state`); Point of Sale ▸ **Freedelity Sales** lists what is not sent.
  Anonymous orders only close the terminal session.
- **Returns take the points back.** A refund is registered as a sale with a negative `total` for the customer who got
  the points, found through the refunded lines: nobody has to identify. It uses its own session (`<uuid>-return`,
  `select_customer`), opened when the terminal serves nobody, and waits when the terminal or the platform cannot be
  reached. Goods bought anonymously give nothing back; goods bought by another customer than the one identified on the
  order are left out, with a warning. Vouchers used on the purchase are not given back.
- Everything that differs between Odoo versions lives in `static/src/app/compat.js` and the validation hook
  (`payment_screen.js` on 18, `order_payment_validation.js` since 19). Odoo 20 uses OWL 3, so its templates differ too.

## Configuration

Point of Sale ▸ Configuration ▸ Settings ▸ **Freedelity Loyalty**: enable, terminal IP address, port (9005),
how vouchers are booked, voucher product (created by the module) or voucher payment method, optional automatic
identification start. Products: tab Point of Sale ▸ **Excluded from Freedelity**.
After changing these settings, open the register again from Odoo: refreshing its page (F5) keeps the old ones.
The terminal must allow the IP address of the cash register.

## Development

```bash
dev/run-tests.sh 20.0                   # install + all tests (backend + POS tours) in podman, in parallel
dev/run-demo.sh 20.0                    # demo data + fake terminal: http://localhost:38069 (admin/admin)
dev/vm.sh 20.0                          # a real server in a VM, official package, Belgian shop: http://localhost:20069
python3 pos_freedelity/tests/ecr_mock.py --port 9005   # fake CustomerScreen terminal on its own
```

`dev/Dockerfile` builds `pos-freedelity-dev:20.0` (official `odoo:20.0` + Chrome + websocket-client, needed by the tours).

## Support

Freedelity SA — Rue Altiero Spinelli 7, 1401 Nivelles, Belgium — support@freedelity.be

License: LGPL-3 (see `pos_freedelity/LICENSE` and `pos_freedelity/COPYING`).
