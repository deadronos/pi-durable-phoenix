#!/bin/sh
set -eu

host_key=/var/lib/pi-env-host-keys/ssh_host_ed25519_key
if [ ! -s "$host_key" ]; then
  ssh-keygen -q -t ed25519 -N '' -f "$host_key"
fi

install -m 0644 /run/secrets/pi_env_authorized_keys /etc/ssh/pi_env_authorized_keys

exec /usr/sbin/sshd -D -e -f /dev/null -h "$host_key" \
  -o AllowUsers=worker \
  -o AuthorizedKeysFile=/etc/ssh/pi_env_authorized_keys \
  -o AuthenticationMethods=publickey \
  -o PasswordAuthentication=no \
  -o KbdInteractiveAuthentication=no \
  -o PermitRootLogin=no \
  -o DisableForwarding=yes \
  -o PermitUserEnvironment=no \
  -o PermitUserRC=no
