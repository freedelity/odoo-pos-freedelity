#!/usr/bin/env bash
# A real Odoo server in a virtual machine (Ubuntu 24.04 + PostgreSQL + the official Odoo package), with this
# module installed the way a customer does it, demo data and the fake terminal. For acceptance and screenshots.
#   dev/vm.sh 20.0            create (or start) -> Odoo on http://localhost:20069 (admin/admin), terminal on :20905
#   dev/vm.sh 20.0 update     copy the module again and upgrade it
#   dev/vm.sh 20.0 reset      start again with a new demo shop
#   dev/vm.sh 20.0 ssh [cmd]  open a shell
#   dev/vm.sh 20.0 stop | destroy
# Needs KVM, qemu and xorriso. Ports: <major>069 Odoo, <major>905 terminal, <major>022 SSH, on 127.0.0.1 only.
set -euo pipefail
VERSION=${1:?Odoo version, e.g. 20.0}
ACTION=${2:-start}
MAJOR=${VERSION%%.*}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
CACHE=${XDG_CACHE_HOME:-$HOME/.cache}/odoo-vm
VM=$CACHE/$MAJOR
BASE=$CACHE/noble.img
KEY=$CACHE/id_ed25519
mkdir -p "$VM"
[ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N '' -f "$KEY"

vm_ssh() {
    ssh -q -i "$KEY" -p "${MAJOR}022" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
        -o ConnectTimeout=5 root@127.0.0.1 "$@"
}
# The saved process id may belong to another program after a reboot: check that it is this VM.
running() { [ -f "$VM/pid" ] && tr '\0' ' ' 2>/dev/null <"/proc/$(tr -d ' \n' <"$VM/pid")/cmdline" | grep -q -- "-name odoo$MAJOR "; }
push_module() {
    tar -C "$ROOT" --exclude=__pycache__ -cf - pos_freedelity |
        vm_ssh 'rm -rf /opt/odoo-addons/pos_freedelity && mkdir -p /opt/odoo-addons && tar -C /opt/odoo-addons --no-same-owner -xf -'
}

# A new Belgian database: country first, so the accounts, VAT rates and currency are the Belgian ones.
# Commands that read no input get /dev/null, or they would swallow the rest of this script.
create_shop() {
    {
        cat <<'REMOTE'
set -euo pipefail
systemctl stop odoo
su postgres -c "dropdb --if-exists demo"
run() { su odoo -s /bin/sh -c "TERMINAL_PORT=$TERMINAL_PORT odoo $* -c /etc/odoo/odoo.conf -d demo --no-http"; }
run "-i base --without-demo=all --stop-after-init" </dev/null
echo "env.company.country_id = env.ref('base.be'); env.company.currency_id = env.ref('base.EUR'); env.cr.commit()" | run shell
run "-i l10n_be,point_of_sale,pos_freedelity --without-demo=all --stop-after-init" </dev/null
run shell <<'PY' | grep 'SHOP READY'
REMOTE
        cat "$ROOT/dev/vm_shop.py"
        printf 'PY\nsystemctl restart freedelity-terminal\nsystemctl start odoo\n'
    } | vm_ssh "TERMINAL_PORT=${MAJOR}905 bash -s"
}

case $ACTION in
stop) running && { vm_ssh poweroff || true; }; exit 0 ;;
destroy) if running; then kill "$(cat "$VM/pid")"; fi; rm -rf "$VM"; exit 0 ;;
ssh) shift 2; vm_ssh "$@"; exit ;;
reset) push_module; create_shop; exit ;;
update)
    push_module
    vm_ssh 'systemctl stop odoo && su odoo -s /bin/sh -c "odoo -c /etc/odoo/odoo.conf -d demo -u pos_freedelity --stop-after-init --no-http" && systemctl restart freedelity-terminal && systemctl start odoo'
    exit ;;
start) ;;
*) echo "unknown action $ACTION" >&2; exit 2 ;;
esac

running && { echo "already running: http://localhost:${MAJOR}069"; exit 0; }
[ -f "$BASE" ] || { curl -fL# -o "$BASE.part" https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img; mv "$BASE.part" "$BASE"; }
if [ ! -f "$VM/disk.qcow2" ]; then
    qemu-img create -q -f qcow2 -F qcow2 -b "$BASE" "$VM/disk.qcow2" 16G
    mkdir -p "$VM/seed"
    printf 'instance-id: odoo-%s\nlocal-hostname: odoo%s\n' "$MAJOR" "$MAJOR" >"$VM/seed/meta-data"
    cat >"$VM/seed/user-data" <<EOF
#cloud-config
disable_root: false
users: [{name: root, ssh_authorized_keys: ["$(cat "$KEY.pub")"]}]
EOF
    xorriso -as mkisofs -quiet -V cidata -J -r -o "$VM/seed.iso" "$VM/seed"
fi
qemu-system-x86_64 -name "odoo$MAJOR" -enable-kvm -cpu host -smp 3 -m 3072 -display none -daemonize -pidfile "$VM/pid" \
    -drive "file=$VM/disk.qcow2,if=virtio,discard=unmap" -drive "file=$VM/seed.iso,media=cdrom,readonly=on" \
    -nic "user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:${MAJOR}022-:22,hostfwd=tcp:127.0.0.1:${MAJOR}069-:8069,hostfwd=tcp:127.0.0.1:${MAJOR}905-:9005"
until vm_ssh true; do sleep 2; done

if ! vm_ssh 'test -f /root/installed'; then
    push_module
    vm_ssh "bash -euo pipefail -s $VERSION $MAJOR" <<'REMOTE'
VERSION=$1 MAJOR=$2
export DEBIAN_FRONTEND=noninteractive
cloud-init status --wait >/dev/null || true
apt-get -q update
apt-get -qy install postgresql python3-phonenumbers curl  # phonenumbers: Peppol, installed with the Belgian accounts
curl -fsSo /tmp/odoo.deb "https://nightly.odoo.com/$VERSION/nightly/deb/odoo_$VERSION.latest_all.deb"
apt-get -qy install /tmp/odoo.deb
systemctl stop odoo
ADDONS=$(python3 -c 'import odoo, os; print(os.path.join(list(odoo.__path__)[0], "addons"))')
cat >/etc/odoo/odoo.conf <<EOF
[options]
db_user = odoo
dbfilter = ^demo\$
http_interface = 0.0.0.0
addons_path = $ADDONS,/opt/odoo-addons
EOF
cat >/etc/systemd/system/freedelity-terminal.service <<EOF
[Unit]
Description=Fake Freedelity CustomerScreen terminal
[Service]
ExecStart=/usr/bin/python3 /opt/odoo-addons/pos_freedelity/tests/ecr_mock.py --port 9005
DynamicUser=yes
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now freedelity-terminal
touch /root/installed
REMOTE
    create_shop
fi
vm_ssh 'dpkg-query -W odoo; curl -sS --retry 30 --retry-connrefused -o /dev/null -w "Odoo answers %{http_code}\n" http://localhost:8069/web/login'
echo "Odoo $VERSION: http://localhost:${MAJOR}069 (admin/admin) - fake terminal: 127.0.0.1:${MAJOR}905"
