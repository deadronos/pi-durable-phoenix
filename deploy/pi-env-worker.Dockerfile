FROM debian:trixie-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssh-server git ca-certificates \
  && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub \
  && useradd --create-home --shell /bin/bash worker \
  && passwd --delete worker \
  && install -d -o worker -g worker /workspace \
  && install -d -m 0700 /var/lib/pi-env-host-keys \
  && install -d /run/sshd

COPY --chmod=0755 deploy/pi-env-worker.sh /usr/local/bin/pi-env-worker
ENTRYPOINT ["/usr/local/bin/pi-env-worker"]
