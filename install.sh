#!/bin/bash
# =====================================================================================
# SOL predikcia – inštalácia na vlastný server (Debian alebo Ubuntu)
# Spúšťa sa raz, jedným príkazom z návodu. Môžeš ho pokojne spustiť aj znova: nič nevymaže,
# učenie aj tajný odkaz ostanú, len sa všetko dá do poriadku.
#   curl -fsSL https://raw.githubusercontent.com/samuelkral-cmyk/sol-notifikacie/main/install.sh | bash -s -- NAZOV-KANALA-NTFY
# =====================================================================================
main() {   # everything is read before anything runs, so a broken download does nothing
set -u
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a LC_ALL=C.UTF-8
REPO_URL=${SOL_REPO:-https://github.com/samuelkral-cmyk/sol-notifikacie.git}
BRANCH=${SOL_BRANCH:-main}
BASE=${SOL_BASE:-/opt/sol}
DATA=${SOL_DATA:-/var/lib/sol}
ENVF=${SOL_ENV:-/etc/sol.env}
LOG=${SOL_LOG:-/var/log/sol-install.log}

G=$'\e[1;32m'; R=$'\e[1;31m'; Y=$'\e[1;33m'; B=$'\e[1m'; N=$'\e[0m'
krok() { echo; echo "${B}[$1/6] $2${N}"; }
ok() { echo "      ${G}hotovo${N} $*"; }
koniec() {
  echo; echo "${R}Nepodarilo sa: $1${N}"
  [ -n "${2:-}" ] && echo "$2"
  echo; echo "Označ celý text v okne, skopíruj ho a pošli ho Claudovi do chatu. Poradí ti."
  echo "Posledné riadky záznamu:"; tail -n 12 "$LOG" 2>/dev/null | sed 's/^/   /'
  exit 1
}

echo
echo "${B}SOL predikcia: inštalujem appku na tento server${N}"
echo "Trvá to pár minút. Okno nezatváraj a nič nepíš, kým neuvidíš HOTOVO."

[ "$(id -u)" = 0 ] || { echo "${R}Prihlás sa ako root (v návode krok Pripoj sa na server).${N}"; exit 1; }
: > "$LOG" 2>/dev/null || LOG=/tmp/sol-install.log
command -v apt-get >/dev/null || koniec "tento systém nepoznám" "Appka potrebuje Debian alebo Ubuntu."

# ---- the secret channel name: from the command, from an earlier install, or typed in
OLD_TOPIC=; OLD_KEY=; OLD_PORT=; OLD_AK=
if [ -f "$ENVF" ]; then
  OLD_TOPIC=$(sed -n 's/^NTFY_TOPIC=//p' "$ENVF"); OLD_KEY=$(sed -n 's/^SOL_KEY=//p' "$ENVF"); OLD_PORT=$(sed -n 's/^PORT=//p' "$ENVF"); OLD_AK=$(sed -n 's/^ANTHROPIC_API_KEY=//p' "$ENVF")
fi
TOPIC=$(printf '%s' "${1:-$OLD_TOPIC}" | tr -d '[:space:]')
while ! printf '%s' "$TOPIC" | grep -Eq '^[A-Za-z0-9_-]{6,64}$'; do
  if [ -r /dev/tty ]; then
    echo; echo "Napíš názov svojho kanála z appky ntfy (začína sol-) a stlač Enter:"
    read -r TOPIC </dev/tty || koniec "chýba názov kanála ntfy"
    TOPIC=$(printf '%s' "$TOPIC" | tr -d '[:space:]')
  else koniec "chýba názov kanála ntfy" "Pridaj ho na koniec príkazu, presne ako v návode."; fi
done

krok 1 "Pripravujem systém a sťahujem potrebné programy"
apti() { # a fresh server may still be busy with its own first updates: wait for them
  local n
  for n in $(seq 1 40); do
    apt-get -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confold "$@" >"$LOG.apt" 2>&1 </dev/null; local r=$?
    cat "$LOG.apt" >>"$LOG"; [ $r = 0 ] && return 0
    grep -qiE 'lock|temporar|resolve' "$LOG.apt" || return 1
    [ "$n" = 1 ] && echo "      server ešte dokončuje svoje prvé nastavenia, chvíľu čakám…"
    sleep 10
  done
  return 1
}
apti update || koniec "server sa nedostal na internet" "Skús v okne napísať:  ping -c 2 debian.org"
apti install -y ca-certificates curl git nodejs || koniec "nenainštalovali sa programy git a nodejs"
apti install -y unattended-upgrades || true
apti install -y systemd-timesyncd || true
apti install -y qrencode || true
NODE=$(command -v node || command -v nodejs) || koniec "chýba program node"
V=$("$NODE" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
[ "$V" -ge 18 ] || koniec "systém je príliš starý (node $V)" "V paneli netcup preinštaluj server na Debian 13 a spusti príkaz znova."
FREE=$(df -Pm / | awk 'NR==2{print $4}')
[ "${FREE:-9999}" -ge 400 ] || koniec "na disku je málo miesta (${FREE} MB)"
ok "node $V, voľné miesto ${FREE} MB"

krok 2 "Zapínam automatické bezpečnostné aktualizácie"
mkdir -p /etc/apt/apt.conf.d /etc/systemd/journald.conf.d
cat > /etc/apt/apt.conf.d/52sol <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:30";
EOF
printf '[Journal]\nSystemMaxUse=200M\n' > /etc/systemd/journald.conf.d/sol.conf
timedatectl set-ntp true >>"$LOG" 2>&1 || true
ok "server sa bude udržiavať sám"

krok 3 "Sťahujem appku z GitHubu"
id sol >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin sol >>"$LOG" 2>&1 || koniec "nevytvoril sa používateľ sol"
mkdir -p "$BASE/v" "$DATA" && chown sol:sol "$DATA" && chmod 750 "$DATA"
if [ -d "$BASE/repo/.git" ]; then git -C "$BASE/repo" remote set-url origin "$REPO_URL"; else rm -rf "$BASE/repo"; git clone -q --depth 1 --branch "$BRANCH" "$REPO_URL" "$BASE/repo" >>"$LOG" 2>&1 || koniec "appka sa nestiahla z GitHubu" "Napíš Claudovi, či už program nahral na GitHub."; fi
git -C "$BASE/repo" fetch -q --depth 1 origin "$BRANCH" >>"$LOG" 2>&1 && git -C "$BASE/repo" reset -q --hard FETCH_HEAD >>"$LOG" 2>&1 || koniec "appka sa nestiahla z GitHubu"
[ -f "$BASE/repo/server.js" ] && [ -f "$BASE/repo/update.sh" ] || koniec "na GitHube ešte nie je serverová verzia appky" "Napíš Claudovi, nech ju tam nahrá, a potom spusti ten istý príkaz znova."
ok

krok 4 "Nastavujem tajný odkaz a notifikácie"
pub4() { printf '%s\n' "$@" | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | grep -vE '^(10|127|169\.254|192\.168|172\.(1[6-9]|2[0-9]|3[01])|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7]))\.' | head -1; }
SSHIP=$(printf '%s' "${SSH_CONNECTION:-}" | awk '{print $3}')
IP=$(pub4 "$SSHIP" "$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')" "$(hostname -I 2>/dev/null)")
[ -n "$IP" ] || IP=$(pub4 "$(curl -4 -fsS -m 10 https://api.ipify.org 2>/dev/null || true)")
[ -n "$IP" ] || case "$SSHIP" in *:*) IP="[$SSHIP]";; ?*) IP=$SSHIP;; esac
[ -n "$IP" ] || koniec "neviem zistiť IP adresu servera" "Spusti príkaz znova cez pripojenie z návodu (ssh root@…)."
PORT=${SOL_PORT:-${OLD_PORT:-80}}
if [ -z "$OLD_PORT" ] && command -v ss >/dev/null && ss -Hltn "sport = :$PORT" 2>/dev/null | grep -q .; then PORT=8080; fi
KEY=${OLD_KEY:-$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' | cut -c1-24)}
URL="http://$IP"; [ "$PORT" = 80 ] || URL="$URL:$PORT"
umask 077
{ echo "NTFY_TOPIC=$TOPIC"; echo "SOL_KEY=$KEY"; echo "PORT=$PORT"; echo "PUBLIC_URL=$URL"; echo "ANTHROPIC_API_KEY=$OLD_AK"; [ -n "${SOL_EXTRA:-}" ] && printf '%b\n' "$SOL_EXTRA"; } > "$ENVF"
umask 022
chown root:sol "$ENVF"; chmod 640 "$ENVF"
ok

krok 5 "Spúšťam appku"
SOL_BASE="$BASE" SOL_DATA="$DATA" SOL_ENV="$ENVF" SOL_BRANCH="$BRANCH" bash "$BASE/repo/update.sh" --install >>"$LOG" 2>&1 || koniec "appka sa nespustila"
ok

krok 6 "Appka sťahuje sviečky a prvýkrát počíta model"
H=; for _ in $(seq 1 100); do H=$(curl -s -m 4 "http://127.0.0.1:$PORT/zdravie" 2>/dev/null || true); case "$H" in ok*) break;; esac; printf '.'; sleep 3; done; echo
case "$H" in
  ok*) ok ;;
  start*) echo "      ${Y}Appka beží, ale burzy zatiaľ neodpovedajú. Skúša to ďalej sama, správa ti príde do mobilu.${N}" ;;
  *) journalctl -u sol -n 20 --no-pager >>"$LOG" 2>&1 || true; koniec "appka neodpovedá" ;;
esac

LINK="$URL/?k=$KEY"
# installed again: the app is not new, so ask it for a message to tap on
[ -n "$OLD_KEY" ] && curl -s -m 60 -o /dev/null -X POST -H "x-sol-key: $KEY" -H 'Content-Type: application/json' -d '{"a":"test"}' "http://127.0.0.1:$PORT/api/akcia"
echo
echo "${G}=============================================${N}"
echo "${G}  HOTOVO. Appka beží na serveri nonstop.${N}"
echo "${G}=============================================${N}"
echo
echo "V mobile ti prišla správa do appky ntfy. Ťukni na ňu a otvorí sa tvoja appka."
if command -v qrencode >/dev/null; then echo "Alebo naskenuj tento kód fotoaparátom v mobile:"; echo; qrencode -t ANSIUTF8 -m 1 "$LINK" 2>/dev/null || true; fi
echo
echo "Tvoj tajný odkaz (nikomu ho neposielaj):"
echo "  ${B}$LINK${N}"
echo "Keď ho budeš potrebovať znova, napíš tu príkaz:  sol-odkaz"
echo
echo "Toto okno už môžeš zavrieť. Appka beží ďalej aj bez neho."
rm -f "$LOG.apt"
}
main "$@"
