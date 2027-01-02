#!/usr/bin/env bash
# curl for the Telegram API, with retries. Usage:
#   scripts/tg-curl.sh read <curl args…>   — getMe, getChat…: harmless to repeat
#   scripts/tg-curl.sh send <curl args…>   — sendMessage, sendPhoto…: posts
#
# A GitHub runner's connection to Telegram occasionally drops (curl exit 35),
# and one drop used to cost the channel that day's post.
#
# `read` retries any curl failure. `send` retries ONLY failures that happen
# before the request leaves: 5/6 DNS, 7 connect, 35 TLS handshake. Anything
# later (28 timeout, 52 empty reply, 56 reset) may have been delivered, and a
# missing post is better than a duplicate one, so those still fail the run.
#
# Each attempt's body is held back until it succeeds, so stdout is always one
# complete response. TG_RETRY_DELAY exists for the tests.
set -u

mode="${1:-}"
case "$mode" in
  read|send) shift ;;
  *) echo "usage: tg-curl.sh read|send <curl args>" >&2; exit 2 ;;
esac

tries=5
delay="${TG_RETRY_DELAY:-3}"
for ((i = 1; ; i++)); do
  rc=0
  body=$(curl -sS --connect-timeout 10 --max-time 60 "$@") || rc=$?
  if [ "$rc" -eq 0 ]; then
    printf '%s' "$body"
    exit 0
  fi
  case "$mode:$rc" in
    send:5|send:6|send:7|send:35|read:*) ;;
    *)
      echo "::error::Telegram request failed (curl exit $rc) and may have been delivered, so it was not retried. Check the channel before re-running." >&2
      exit "$rc" ;;
  esac
  if [ "$i" -ge "$tries" ]; then
    echo "::error::Could not reach Telegram after $tries attempts (curl exit $rc)." >&2
    exit "$rc"
  fi
  echo "Telegram connection failed (curl exit $rc), attempt $i of $tries — retrying." >&2
  sleep "$((delay * i))"
done
