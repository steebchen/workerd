#!/bin/sh
# Usage: drop.sh <workerd binary>. Checks from the outside that the memory of a tenant that was
# removed with drop() is freed, but not before its last stream has ended.
set -u
BIN=$1
DIR=$(dirname "$0")
OUT=$(mktemp -d)
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2] want [$3]"; fail=1; fi; }
holds() { if [ "$2" "$3" "$4" ]; then echo "PASS $1 ($2 $3 $4)"; else echo "FAIL $1: [$2] is not $3 [$4]"; fail=1; fi; }
t() { curl -s --max-time 30 "http://127.0.0.1:8083$1"; }
size() { wc -c <"$1" | tr -d ' '; }
rss_mib() { echo $(($(ps -o rss= -p "$PID") / 1024)); }

$BIN serve --experimental "$DIR/drop.capnp" >"$OUT/log" 2>&1 &
PID=$!
sleep 2

# Load and drop one first, so that what the process keeps for reuse is part of the comparison.
t '/?name=warm-up' >/dev/null
check "a loaded tenant is dropped once" "$(t '/drop?name=warm-up') $(t '/drop?name=warm-up')" "true false"
sleep 2
before=$(rss_mib)

i=0
while [ $i -lt 10 ]; do
	t "/?name=n$i" >/dev/null
	t "/drop?name=n$i" >/dev/null
	i=$((i + 1))
done
sleep 2
holds "10 dropped tenants of 64 MiB are freed (MiB)" "$(($(rss_mib) - before))" -lt 128

i=0
STREAMS=
while [ $i -lt 5 ]; do
	curl -sN --max-time 60 "http://127.0.0.1:8083/stream?name=s$i" >"$OUT/s$i" &
	STREAMS="$STREAMS $!"
	i=$((i + 1))
done
sleep 2
for i in 0 1 2 3 4; do t "/drop?name=s$i" >/dev/null; done
sleep 1
bytes=$(size "$OUT/s0")
sleep 3
holds "the stream of a dropped tenant goes on (bytes)" "$(size "$OUT/s0")" -gt $((bytes + 50))
holds "tenants with an open stream keep their memory (MiB)" "$(($(rss_mib) - before))" -ge 256
kill $STREAMS
sleep 3
holds "it is freed after their streams have ended (MiB)" "$(($(rss_mib) - before))" -lt 128

kill -TERM $PID
wait $PID
check "a normal stop is not held up" "$?" "0"
rm -r "$OUT"
exit $fail
