#!/bin/sh
set -eu

# Compose starts this short bootstrap as root; application processes are exec'd
# as the checkout owner. Direct image users retain the image's non-root default.
if [ "$(id -u)" != 0 ]; then
    exec "$@"
fi

owner_file=${ASAREE_OWNER_FILE:-/run/asaree/checkout-owner}
owner_uid=1000
owner_gid=1000
if [ -f "$owner_file" ]; then
    owner_uid=$(stat -c %u "$owner_file")
    owner_gid=$(stat -c %g "$owner_file")
    [ "$owner_uid" != 0 ] || owner_uid=1000
    [ "$owner_gid" != 0 ] || owner_gid=1000
fi
runtime_uid=${ASAREE_UID:-$owner_uid}
runtime_gid=${ASAREE_GID:-$owner_gid}
for identifier in "$runtime_uid" "$runtime_gid"; do
    case "$identifier" in
        ''|*[!0-9]*) echo 'ASAREE_UID and ASAREE_GID must be positive numeric IDs.' >&2; exit 1 ;;
    esac
    if ! [ "$identifier" -gt 0 ] || ! [ "$identifier" -le 2147483647 ]; then
        echo 'ASAREE_UID and ASAREE_GID must be between 1 and 2147483647.' >&2
        exit 1
    fi
done

if [ "${ASAREE_PREPARE_STORAGE:-0}" = 1 ]; then
    exec python /usr/local/lib/asaree/prepare-storage.py \
        --uid "$runtime_uid" --gid "$runtime_gid" "$@"
fi

# These homes are image-local, never the mounted application data or source.
case "${ASAREE_RUNTIME_HOME:-/home/asaree}" in
    /home/asaree|/home/node) runtime_home=${ASAREE_RUNTIME_HOME:-/home/asaree} ;;
    *) echo 'Unsupported ASAREE_RUNTIME_HOME.' >&2; exit 1 ;;
esac
if [ -L "$runtime_home" ]; then
    echo 'The application home must not be a symbolic link.' >&2
    exit 1
fi
runtime_user=${runtime_home##*/}
if [ "${ASAREE_EXEC_ONLY:-0}" != 1 ]; then
    mkdir -p "$runtime_home"
    if [ "$(id -g "$runtime_user")" != "$runtime_gid" ]; then
        groupmod --non-unique --gid "$runtime_gid" "$runtime_user"
    fi
    if [ "$(id -u "$runtime_user")" != "$runtime_uid" ] || [ "$(id -g "$runtime_user")" != "$runtime_gid" ]; then
        usermod --non-unique --uid "$runtime_uid" --gid "$runtime_gid" "$runtime_user"
    fi
    chown -h -R -P "$runtime_uid:$runtime_gid" "$runtime_home"
fi
# gosu resets HOME when resolving numeric IDs. Restore the image-local home
# after dropping privileges, including when the inferred ID has no passwd row.
exec gosu "$runtime_uid:$runtime_gid" /usr/bin/env \
    HOME="${HOME:-$runtime_home}" USER="$runtime_user" LOGNAME="$runtime_user" "$@"
