#!/bin/bash
# Entrypoint of a gespann lite sandbox (runs as root, the container --privileged): its own Docker engine
# and a screen for the tester, with the lifetime of both services. gespann itself works as `user` over docker exec.
set -u

# cgroup v2: the engine inside needs the container's processes out of the root cgroup before it can
# delegate controllers (as docker:dind's entrypoint does).
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  mkdir -p /sys/fs/cgroup/init
  xargs -rn1 < /sys/fs/cgroup/cgroup.procs > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null || :
  sed -e 's/ / +/g' -e 's/^/+/' < /sys/fs/cgroup/cgroup.controllers > /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null || :
fi

# A stopped sandbox starts again before every job: leftovers of the last start would block both.
find /run /var/run -maxdepth 2 \( -name 'docker*.pid' -o -name 'containerd*.pid' \) -delete 2>/dev/null
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
# The previous container process namespace is gone. Keep the requested size, clear its old display handle.
rm -f /home/user/.gespann-display{,.pid,.size,.n}

dockerd > /var/log/dockerd.log 2>&1 &
engine=$!
# The tester's browser and the recording share this screen; same size as the browser's viewport.
runuser -u user -- Xvfb :99 -screen 0 1440x900x24 -nolisten tcp > /var/log/xvfb.log 2>&1 &

display=$!

stop() {
  kill "$engine" "$display" 2>/dev/null || true
  wait "$engine" "$display" 2>/dev/null || true
}
trap 'stop; exit 0' TERM INT
wait -n -p ended "$engine" "$display"
if [ "${ended:-}" = "$engine" ]; then
  echo 'The sandbox Docker engine stopped.' >&2
  tail -n 20 /var/log/dockerd.log >&2
else
  echo 'The sandbox display stopped.' >&2
  tail -n 20 /var/log/xvfb.log >&2
fi
stop
exit 1
