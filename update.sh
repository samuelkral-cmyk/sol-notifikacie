#!/bin/bash
# =====================================================================================
# Server si toto spúšťa sám každé 2 minúty:
#  - pozrie, či je na GitHube nová úprava; stiahne ju, vyskúša a až potom nasadí,
#  - keď nová verzia nenabehne, vráti predošlú a dá vedieť do mobilu,
#  - keď sa appka zasekne, reštartuje ju.
# =====================================================================================
set -u
BASE=${SOL_BASE:-/opt/sol}; DATA=${SOL_DATA:-/var/lib/sol}; ENVF=${SOL_ENV:-/etc/sol.env}; BRANCH=${SOL_BRANCH:-main}
REPO=$BASE/repo; RUN=${SOL_RUN:-/run}; UNITS=${SOL_UNITS:-/etc/systemd/system}; SBIN=${SOL_SBIN:-/usr/local/sbin}
val() { sed -n "s/^$1=//p" "$ENVF" 2>/dev/null | head -1; }
PORT=$(val PORT); PORT=${PORT:-80}; TOPIC=$(val NTFY_TOPIC); NTFY=$(val NTFY_SERVER); NTFY=${NTFY:-https://ntfy.sh}
NODE=$(command -v node || command -v nodejs)
say() { echo "$*"; }
health() { curl -s -m 5 "http://127.0.0.1:$PORT/zdravie" 2>/dev/null; }
tell() { [ -n "$TOPIC" ] && curl -s -m 15 -o /dev/null -G "$NTFY/$TOPIC/publish" --data-urlencode "title=$1" --data-urlencode "message=$2" --data-urlencode "priority=${3:-3}" --data-urlencode "tags=${4:-warning}"; return 0; }

if [ "${1:-}" != --units ]; then exec 9>"$RUN/sol-update.lock"; fi
if [ "${1:-}" = --units ]; then :; elif [ "${1:-}" = --install ]; then flock -w 300 9; else flock -n 9 || exit 0; fi

put() { # write a file only when its content changed; returns 0 when it did
  local t; t=$(mktemp); cat > "$t"
  if cmp -s "$t" "$1"; then rm -f "$t"; return 1; fi
  install -m "$2" "$t" "$1"; rm -f "$t"; return 0
}
units() {
  local ch=0
  put "$UNITS/sol.service" 644 <<EOF && ch=1
[Unit]
Description=SOL predikcia, appka beží nonstop
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
User=sol
EnvironmentFile=$ENVF
Environment=DATA_DIR=$DATA NODE_ENV=production
WorkingDirectory=$BASE/app
ExecStart=$NODE --max-old-space-size=512 $BASE/app/server.js
Restart=always
RestartSec=5
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DATA
MemoryMax=1G

[Install]
WantedBy=multi-user.target
EOF
  put "$UNITS/sol-update.service" 644 <<EOF && ch=1
[Unit]
Description=SOL predikcia, úpravy z GitHubu a kontrola behu
After=network-online.target

[Service]
Type=oneshot
ExecStart=$SBIN/sol-update
EOF
  put "$UNITS/sol-update.timer" 644 <<EOF && ch=1
[Unit]
Description=SOL predikcia, každé 2 minúty

[Timer]
OnBootSec=90
OnUnitActiveSec=120
AccuracySec=10

[Install]
WantedBy=timers.target
EOF
  put "$SBIN/sol-update" 755 <<EOF
#!/bin/bash
# runs a copy of the deployed (already tested) update script, so it never changes under its own hands
T=\$(mktemp) && cp $BASE/app/update.sh "\$T" && SOL_BASE=$BASE SOL_DATA=$DATA SOL_ENV=$ENVF SOL_BRANCH=$BRANCH bash "\$T" "\$@"; R=\$?; rm -f "\$T"; exit \$R
EOF
  put "$SBIN/sol-odkaz" 755 <<EOF
#!/bin/bash
# shows the secret link to the app again
. <(grep -E '^(PUBLIC_URL|SOL_KEY)=' $ENVF)
L="\$PUBLIC_URL/?k=\$SOL_KEY"
command -v qrencode >/dev/null && qrencode -t ANSIUTF8 -m 1 "\$L"
echo "Tvoj tajný odkaz (nikomu ho neposielaj):"; echo "  \$L"
EOF
  put "$SBIN/sol-kluc" 755 <<EOF
#!/bin/bash
# optional: an Anthropic API key, then Claude judges the pattern learning instead of the built-in rules
echo "Vlož API kľúč od Claude (začína sk-ant-) a stlač Enter. Pri vkladaní nič neuvidíš, to je v poriadku."
echo "Ak stlačíš iba Enter, kľúč sa zo servera vymaže."
read -rs K </dev/tty; echo
K=\$(printf '%s' "\$K" | tr -d '[:space:]')
case "\$K" in ''|sk-ant-*) ;; *) echo "Toto nevyzerá ako API kľúč. Nič som nezmenil."; exit 1;; esac
[ -z "\$K" ] || printf '%s' "\$K" | grep -qE '^[A-Za-z0-9_-]+$' || { echo "V kľúči je divný znak. Nič som nezmenil."; exit 1; }
sed -i '/^ANTHROPIC_API_KEY=/d' $ENVF; echo "ANTHROPIC_API_KEY=\$K" >> $ENVF
systemctl restart sol.service
[ -n "\$K" ] && echo "Hotovo. Učenie patternu bude odteraz posudzovať Claude." || echo "Hotovo. Kľúč je vymazaný, rozhodujú zabudované pravidlá."
EOF
  [ $ch = 1 ] && systemctl daemon-reload
  return 0
}
sig() { git -C "$REPO" ls-tree -r "$1" | grep -vE $'\t(README\\.md|state\\.json|sol-notify\\.js|\\.github/.*)$' | sha1sum | cut -c1-40; }
prepare() { # unpack one version aside and test it; 0 = ready
  local rev=$1 d=$BASE/v/$1
  [ -f "$d/REV.json" ] && return 0
  rm -rf "$d.tmp"; mkdir -p "$d.tmp"
  git -C "$REPO" archive "$rev" | tar -x -C "$d.tmp" || return 1
  MSG=$(git -C "$REPO" log -1 --format=%s "$rev") AT=$(git -C "$REPO" log -1 --format=%ct "$rev") ID=$rev \
    "$NODE" -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({id:process.env.ID,msg:process.env.MSG,at:1000*process.env.AT}))' "$d.tmp/REV.json" || return 1
  ( cd "$d.tmp" && bash -n update.sh && bash -n install.sh && "$NODE" --check server.js && timeout 180 "$NODE" server.js --selftest ) || { rm -rf "$d.tmp"; return 1; }
  sig "$rev" > "$d.tmp/.sig"
  chmod -R a+rX "$d.tmp"; rm -rf "$d"; mv "$d.tmp" "$d"
}
point() { ln -sfn "$1" "$BASE/app.new" && mv -Tf "$BASE/app.new" "$BASE/app"; }
came_up() { # the new process answers with its own version; "start" is fine too (exchanges may be slow)
  local s=${1:0:7} h st=0
  for _ in $(seq 1 "${SOL_WAIT:-60}"); do
    h=$(health)
    case "$h" in "ok $s") return 0;; "start $s") st=$((st+1)); [ $st -ge 40 ] && return 0;; esac
    sleep 3
  done
  [ $st -gt 0 ]
}

if [ "${1:-}" = --units ]; then units; exit 0; fi
apply_units() { bash "$BASE/app/update.sh" --units; }   # services and helpers as the deployed version wants them

if [ "${1:-}" = --install ]; then
  REV=$(git -C "$REPO" rev-parse HEAD)
  prepare "$REV" || { say "nová verzia neprešla skúškou"; exit 1; }
  point "$BASE/v/$REV"; units
  systemctl enable sol.service sol-update.timer >/dev/null 2>&1
  systemctl restart sol.service && systemctl start sol-update.timer
  exit $?
fi

# ---- 1) something new on GitHub?
CUR=$(basename "$(readlink -f "$BASE/app")")
if git -C "$REPO" fetch -q --depth 1 origin "$BRANCH" 2>/dev/null; then
  NEW=$(git -C "$REPO" rev-parse FETCH_HEAD)
  if [ -n "$NEW" ] && [ "$NEW" != "$CUR" ] && ! grep -qx "$NEW" "$BASE/bad" 2>/dev/null && [ "$(sig "$NEW")" != "$(cat "$BASE/app/.sig" 2>/dev/null)" ]; then
    git -C "$REPO" reset -q --hard "$NEW"
    TXT=$(git -C "$REPO" log -1 --format=%s)
    if [ ! -f "$REPO/server.js" ]; then say "v novej verzii chýba server.js, nechávam starú"; echo "$NEW" >> "$BASE/bad"
    elif ! prepare "$NEW"; then
      echo "$NEW" >> "$BASE/bad"; say "úprava ${NEW:0:7} neprešla skúškou"
      tell "SOL appka: úprava sa nenasadila" "Úprava „${TXT}“ neprešla skúškou, preto beží ďalej predošlá verzia. Napíš to Claudovi." 3 warning
    else
      point "$BASE/v/$NEW"; apply_units; systemctl restart sol.service
      if came_up "$NEW"; then say "nasadené ${NEW:0:7}: $TXT"; rm -f "$RUN/sol-bad"
      else
        echo "$NEW" >> "$BASE/bad"; point "$BASE/v/$CUR"; apply_units; systemctl restart sol.service; came_up "$CUR"
        say "úprava ${NEW:0:7} nenabehla, vrátil som ${CUR:0:7}"
        tell "SOL appka: vrátil som predošlú verziu" "Úprava „${TXT}“ sa po nasadení nerozbehla. Beží predošlá verzia, učenie sa nestratilo. Napíš to Claudovi." 4 warning
      fi
      CUR=$(basename "$(readlink -f "$BASE/app")")
      ls -1dt "$BASE"/v/*/ 2>/dev/null | sed 's:/$::' | grep -v "/$CUR$" | tail -n +3 | xargs -r rm -rf
    fi
    exit 0
  fi
fi

# ---- 2) is the app alive?
case "$(health)" in ok*|start*) rm -f "$RUN/sol-bad"; exit 0;; esac
N=$(( $(cat "$RUN/sol-bad" 2>/dev/null || echo 0) + 1 )); echo "$N" > "$RUN/sol-bad"
if [ "$N" -ge 3 ]; then
  say "appka neodpovedá, reštartujem ju"; systemctl restart sol.service; echo 0 > "$RUN/sol-bad"
  L=$(cat "$RUN/sol-told" 2>/dev/null || echo 0); T=$(date +%s)
  if [ $((T-L)) -ge 21600 ]; then echo "$T" > "$RUN/sol-told"; tell "SOL server: appku som reštartoval" "Appka niekoľko minút neodpovedala, preto som ju spustil znova. Ak sa to opakuje, napíš to Claudovi." 3 warning; fi
fi
exit 0
