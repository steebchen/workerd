#!/bin/sh
# Usage: memory.sh <workerd binary>. Checks workerMemoryBudgetBytes and workerMemoryLimitBytes from
# the outside: a tenant that fills its memory is stopped, named in the log and loaded again, while
# the process, another tenant and that tenant's open stream go on.
set -u
BIN=$1
DIR=$(dirname "$0")
OUT=$(mktemp -d)
LOG=$OUT/log
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2] want [$3]"; fail=1; fi; }
holds() { if [ "$2" "$3" "$4" ]; then echo "PASS $1 ($2 $3 $4)"; else echo "FAIL $1: [$2] is not $3 [$4]"; fail=1; fi; }
t() {
	path=$1
	shift
	: >"$OUT/body"
	curl -s --max-time 60 -o "$OUT/body" -w '%{http_code} ' "$@" "http://127.0.0.1:8081$path"
	cat "$OUT/body"
}
size() { wc -c <"$1" | tr -d ' '; }
rss() { ps -o rss= -p "$PID" | tr -d ' '; }

$BIN serve --experimental "$DIR/memory.capnp" >"$LOG" 2>&1 &
PID=$!
sleep 2

check "tenants answer" "$(t '/?name=app-a') $(t '/?name=app-b')" "200 requests=1 200 requests=1"
curl -sN --max-time 300 "http://127.0.0.1:8081/stream?name=app-b" >"$OUT/stream-b" &
STREAM_B=$!

n=1
for kind in slow at-once; do
	before=$(size "$OUT/stream-b")
	r=$(t "/$kind?name=app-a" -H 'x-secret: secret-in-header' -d 'secret-in-body')
	check "$kind growth is stopped" "$r" "503 tenant failed: Worker exceeded memory limit."
	if ! kill -0 $PID 2>/dev/null; then
		wait $PID
		echo "FAIL the whole process ended with exit code $?:"
		grep 'fatal\|signal' "$LOG" | cut -c1-200
		kill $STREAM_B 2>/dev/null
		exit 1
	fi
	n=$((n + 1))
	check "the other tenant kept its state ($kind)" "$(t '/?name=app-b')" "200 requests=$n"
	sleep 1
	holds "the other tenant's stream goes on ($kind)" "$(size "$OUT/stream-b")" -gt $((before + 10))
	if [ $kind = slow ]; then
		check "the stopped tenant works again" "$(t '/?name=app-a') $(t '/loads?name=app-a')" "200 requests=1 200 2"
	fi
done
check "a tenant that is stopped again is paused" "$(t '/?name=app-a')" \
	"503 tenant failed: Worker exceeded memory limit repeatedly and is paused."
sleep 6
check "the paused tenant comes back" "$(t '/?name=app-a') $(t '/loads?name=app-a')" "200 requests=1 200 3"

# app-c is dropped at its budget while a stream is open, and goes on growing after that.
curl -sN --max-time 120 "http://127.0.0.1:8081/stream?name=app-c" >"$OUT/stream-c" &
STREAM_C=$!
sleep 1
t '/start-growing?name=app-c' >/dev/null
wait $STREAM_C
check "a dropped or cached copy with a growing stream is stopped (curl)" "$?" "18"
check "its replacement works" "$(t '/?name=app-c' | cut -d' ' -f1)" "200"

# app-d only holds more than its budget: replaced, not stopped. large-e always needs that much, so
# replacing it again would not help. no-budget-f has only the limit.
t '/hold?name=app-d' >/dev/null
t '/hold?name=no-budget-f' >/dev/null
t '/?name=large-e' >/dev/null
i=0
while [ $i -lt 40 ] && [ "$(t '/loads?name=app-d')" = "200 1" ]; do sleep 1; t '/?name=app-d' >/dev/null; i=$((i + 1)); done
check "a tenant over its budget is loaded again" "$(t '/loads?name=app-d')" "200 2"
i=0
while [ $i -lt 45 ]; do sleep 1; t '/?name=large-e' >/dev/null; t '/?name=no-budget-f' >/dev/null; i=$((i + 1)); done
check "a tenant that always needs more is loaded again only once" "$(t '/loads?name=large-e')" "200 2"
check "without a budget nothing is loaded again" "$(t '/loads?name=no-budget-f')" "200 1"

kill -0 $PID 2>/dev/null && echo "PASS the process is still the same" || { echo "FAIL the process ended"; fail=1; }
high() { grep -c "dynamic Worker memory is high; namespace = $1; name = $2;" "$LOG"; }
stopped() { grep -c "stopped dynamic Worker at its memory limit; namespace = loader; name = $1;" "$LOG"; }
check "the log names what was stopped" "$(stopped app-a) $(stopped app-b) $(stopped app-c) $(stopped app-d)" "2 0 1 0"
check "the log names what was dropped" "$(grep -c 'dropped dynamic Worker over its memory budget; namespace = loader; name = app-d;' "$LOG")" "1"
check "the log warns once per copy" "$(high loader app-d) $(high loader large-e) $(high noBudgetLoader no-budget-f)" "1 2 1"
check "the log says once that a tenant is kept" \
	"$(grep -c 'kept dynamic Worker that is over its memory budget again soon after loading; namespace = loader; name = large-e;' "$LOG")" "1"
holds "the warning has the size without a budget, too" \
	"$(sed -n 's/.*memory is high;.*name = no-budget-f; memoryUsage = \([0-9]*\);.*/\1/p' "$LOG")" -ge 134217728
check "the log warns of nobody else" "$(grep -c 'name = app-b' "$LOG")" "0"
check "the log holds nothing of the tenant" "$(grep -c 'secret-in\|x-secret\|not reached' "$LOG")" "0"
grep 'dynamic Worker' "$LOG" | sed 's/^/     /' | cut -c1-300
sleep 1
check "tail events carry the outcome" "$(t /outcomes | grep -c 'app-a exceededMemory')" "2"
sleep 5
holds "memory was given back (RSS KiB)" "$(rss)" -lt $((1000 * 1024))

kill -0 $STREAM_B 2>/dev/null && echo "PASS the other stream is still open" || { echo "FAIL the other stream ended"; fail=1; }
kill $STREAM_B
kill -TERM $PID
wait $PID
check "a normal stop is not held up" "$?" "0"

$BIN serve --experimental "$DIR/memory-static.capnp" >"$LOG" 2>&1 &
PID=$!
sleep 1
curl -s --max-time 60 -o /dev/null http://127.0.0.1:8082/
wait $PID
holds "a Worker from the config is named before the process ends" \
	"$(grep -c 'Worker reached the heap limit; the process ends if it cannot free memory; name = static-hog;' "$LOG")" -ge 1

rm -r "$OUT"
exit $fail
