#!/bin/bash
# The installer's server-control flags, on a made-up control server. Needs only bash (and `script` for
# the one check that types a code at a terminal); no root, no network, no containers.
#   bash tests/local/checks/controlinstall.sh        (from the repository root)
# It runs the flag parsing and the "Server control" part of scripts/install.sh with a fake `curl` in
# front of the real one: --control-token is checked for its shape and against /v1/me before anything is
# written, and --trial asks for the emailed code at the terminal (and refuses without one).
S="$(cd "$(dirname "$0")/../../.." && pwd)/scripts/install.sh"
[[ -f "$S" ]] || S=/work/scripts/install.sh
T=$(mktemp -d); mkdir -p "$T/bin" "$T/opt"
GOOD="dkc_$(printf 'A1b2C3d4E5%.0s' 1 2 3 4)"
BLOCKED="dkc_$(printf 'B1b2C3d4E5%.0s' 1 2 3 4)"
TRIAL="dkc_$(printf 'T1b2C3d4E5%.0s' 1 2 3 4)"
# The fake control server: answers by address and token; FAKE_DOWN=1 answers nothing.
cat > "$T/bin/curl" <<X
#!/bin/bash
[[ -n "\$FAKE_DOWN" ]] && exit 7
url="\${@: -1}"; auth=""; data=""
while [[ \$# -gt 0 ]]; do case \$1 in -H) [[ "\$2" == authorization:* ]] && auth="\${2#authorization: Bearer }"; shift 2 ;; --data-binary) data="\$2"; shift 2 ;; *) shift ;; esac; done
echo "\$url \$auth \$data" >> "$T/calls"
case "\$url" in
  */v1/me)
    case "\$auth" in
      $GOOD|$TRIAL) printf '{"account":{"id":"acc_1","email":"asha@example.com","name":"Asha","status":"active"},"plan":{"id":"pro","name":"Pro"}}\n200' ;;
      $BLOCKED) printf '{"account":{"id":"acc_2","email":"bad@example.com","name":"B","status":"blocked"},"plan":{"id":"free","name":"Free"}}\n200' ;;
      *) printf '{"error":{"code":"token_invalid","message":"This access token is not valid. Ask for a new one and sign in again."}}\n401' ;;
    esac ;;
  */v1/signup/start)
    [[ "\$data" == *'"kind":"server"'* ]] || { printf '{"error":{"code":"bad_request","message":"kind"}}\n400'; exit 0; }
    printf '{"delivery":"admin","expiresAt":"x","message":"Ask the admin for your code. It works for 10 minutes."}\n200' ;;
  */v1/signup/verify)
    if [[ "\$data" == *'"code":"246810"'* ]]; then printf '{"token":"$TRIAL","account":{"id":"acc_3","email":"neha@example.com"},"created":true,"trial":null}\n200'
    else printf '{"error":{"code":"code_wrong","message":"That code is not right. 4 tries are left."},"triesLeft":4}\n400'; fi ;;
  *) printf '{}\n404' ;;
esac
X
chmod +x "$T/bin/curl"
{ echo 'set -Eeo pipefail'
  sed -n '/^DBBKP_VERSION=/p' "$S"
  echo "INSTALL_DIR=$T/opt"
  sed -n '/^# ─── Parse flags/,/^# ─── Logging/p' "$S" | sed '$d'
  sed -n '/^# ─── Logging/,/^# ─── Root check/p' "$S" | sed '$d'
  echo 'LOG_FILE=/dev/null'
  sed -n '/^# ─── Server control: test the token/,/^# ── Server control end/p' "$S"
  echo 'echo "REACHED token=${CONTROL_TOKEN_FLAG:-none} account=${CONTROL_ACCOUNT_LINE:-none} id=$EARLY_SERVER_ID"'
} > "$T/run.sh"
failed=0
# check <label> <expected exit> <text that must appear> <text that must not appear, or -> -- <installer flags>
check() {
  local label=$1 want=$2 has=$3 hasnt=$4; shift 5
  local out code
  out=$(env PATH="$T/bin:$PATH" bash "$T/run.sh" "$@" </dev/null 2>&1); code=$?
  out=$(sed 's/\x1b\[[0-9;]*m//g' <<<"$out")
  if [[ $code == "$want" ]] && grep -qF -- "$has" <<<"$out" && { [[ $hasnt == - ]] || ! grep -qF -- "$hasnt" <<<"$out"; }; then echo "PASS  $label"
  else echo "FAIL  $label  | exit $code"; echo "$out" | tail -5 | sed 's/^/        /'; failed=1; fi
}
U=https://control.example.com
check "a password pasted as the token is refused before anything"   1 "That is not a token from the admin portal. It starts with dkc_" "REACHED" -- --control-url $U --control-token 'hunter2-my-panel-password'
check "a token cut short is refused too"                            1 "It starts with dkc_"            "REACHED"        -- --control-url $U --control-token "${GOOD:0:20}"
check "a good token is tested with /v1/me and names the account"    0 "account=asha@example.com, Pro plan" "ERR"        -- --control-url $U --control-token "$GOOD"
check "the account and plan are printed in the Control line"         0 "the token works (account asha@example.com, Pro plan)" - -- --control-url $U --control-token "$GOOD"
check "a token the control server does not accept stops the install" 1 "Ask your admin for a new token, then run the installer again with --control-token" "REACHED" -- --control-url $U --control-token "dkc_$(printf 'Z9y8X7w6V5%.0s' 1 2 3 4)"
check "a blocked account stops the install"                         1 "bad@example.com is blocked"     "REACHED"        -- --control-url $U --control-token "$BLOCKED"
check "a token needs an address"                                    1 "Add --control-url"               "REACHED"        -- --control-token "$GOOD"
check "http:// is refused without --control-insecure"               1 "is http://"                      "REACHED"        -- --control-url http://10.0.0.5:8787 --control-token "$GOOD"
check "--trial needs an email address"                              1 "--trial needs your email address" "REACHED"       -- --control-url $U --trial nope
check "--trial and --control-token do not go together"              1 "cannot be used with --control-token" "REACHED"    -- --control-url $U --trial a@example.com --control-token "$GOOD"
check "--trial without a terminal points to --control-token"        1 "there is no terminal here"       "REACHED"        -- --control-url $U --trial neha@example.com
check "--dry-run says what it would ask, and asks nothing"          0 "Would ask $U for a free trial for neha@example.com" "Ask the admin" -- --control-url $U --trial neha@example.com --dry-run
out=$(env PATH="$T/bin:$PATH" FAKE_DOWN=1 bash "$T/run.sh" --control-url $U --control-token "$GOOD" </dev/null 2>&1); code=$?
if [[ $code == 1 ]] && grep -qF "did not answer" <<<"$out"; then echo "PASS  an unreachable control server stops the install (FAKE_DOWN)"; else echo "FAIL  unreachable  | exit $code"; failed=1; fi
out=$(env PATH="$T/bin:$PATH" FAKE_DOWN=1 bash "$T/run.sh" --control-url $U --control-token "$GOOD" --yes-offline </dev/null 2>&1); code=$?
if [[ $code == 0 ]] && grep -qF -- "--yes-offline was given" <<<"$out"; then echo "PASS  --yes-offline links anyway when it cannot be reached (FAKE_DOWN)"; else echo "FAIL  yes-offline  | exit $code"; failed=1; fi
# At a terminal: a wrong code, then the right one; the token from the trial is tested like any other.
if command -v script >/dev/null 2>&1; then
  : > "$T/calls"
  out=$( { sleep 1; printf '111111\n'; sleep 1; printf '246810\n'; sleep 1; } | env PATH="$T/bin:$PATH" script -qec "bash $T/run.sh --control-url $U --trial neha@example.com" /dev/null 2>&1 | sed 's/\x1b\[[0-9;]*m//g; s/\r//g')
  if grep -qF "Ask the admin for your code" <<<"$out" && grep -qF "That code is not right. 4 tries are left." <<<"$out" && grep -qF "REACHED token=$TRIAL" <<<"$out" && grep -qF '"kind":"server"' "$T/calls"; then
    echo "PASS  --trial at a terminal: the code is typed, a wrong one is said, the right one gives a token that is tested"
  else echo "FAIL  --trial at a terminal"; echo "$out" | tail -8 | sed 's/^/        /'; failed=1; fi
  id=$(grep -o 'id=srv-[a-z0-9]*' <<<"$out" | head -1); id=${id#id=}
  if [[ -n "$id" ]] && grep -qF "\"deviceId\":\"$id\"" "$T/calls"; then echo "PASS  the trial is asked with the server id the install keeps"; else echo "FAIL  server id"; failed=1; fi
fi
rm -rf "$T"
[[ $failed == 0 ]] && echo "control install check holds"
exit $failed
