#!/bin/zsh
# App Store screenshots from a built app: 2880×1800 (1440×900 pt at 2×), English UI, demo session.
# Usage: scripts/app-store-screenshots.sh [path/to/Phasta.app] [output dir]
# Uses a new temporary library (LAPSCOPE_DATA_DIR) — the working library is not touched.
# Frames are WKWebView snapshots from the UI-smoke harness (no Screen Recording permission needed).
# The satellite frame needs the ArcGIS key in the build and an internet connection.
set -euo pipefail
app=${1:-dist/Phasta.app}
out=${2:-dist/app-store-screenshots}
work=$(mktemp -d)
lib=$work/library
mkdir -p "$out"

run() { # run <name> <script> <page>
  LAPSCOPE_DATA_DIR=$lib perl -e 'alarm 150; exec @ARGV' "$app/Contents/MacOS/Phasta" \
    --ui-smoke-script "$2" --ui-smoke-output "$work/$1.json" --ui-smoke-path "$3" --ui-smoke-size 1440 900 >/dev/null 2>&1 || true
  grep -q '"ok" : true' "$work/$1.json" || { echo "$1 failed: $(grep '"error"' "$work/$1.json")" >&2; exit 1; }
}

cat > "$work/prep.js" <<'EOF'
const $=id=>document.getElementById(id), sleep=ms=>new Promise(r=>setTimeout(r,ms));
const wait=async(test,label)=>{const until=Date.now()+30000;while(!test()){if(Date.now()>until)throw new Error(label);await sleep(100);}};
await wait(()=>$('libraryLoading').hidden,'library');
const put=await fetch('/api/v1/settings',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({language:'en',device_permissions_notice:true})});
if(!put.ok)throw new Error('settings '+put.status);
$('emptyDemo').click();
await wait(()=>!$('sessionScreen').hidden,'demo');
const list=await (await fetch('/api/v1/sessions')).json();
return {ok:true,id:list.sessions[0].id||list.sessions[0].session_id};
EOF
cat > "$work/session.js" <<'EOF'
const $=id=>document.getElementById(id), sleep=ms=>new Promise(r=>setTimeout(r,ms));
const until=Date.now()+20000;while($('sessionScreen').hidden||!$('sessionLaps').querySelector('.sector-time')){if(Date.now()>until)throw new Error('session');await sleep(100);}
await sleep(1500);scrollTo(0,0);await sleep(500);return {ok:true};
EOF
cat > "$work/viewer.js" <<'EOF'
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const until=Date.now()+30000;
while(!(document.getElementById('workspace')&&!document.getElementById('workspace').hidden&&document.querySelectorAll('canvas').length)){if(Date.now()>until)throw new Error('viewer: '+(document.getElementById('warning')?.textContent||''));await sleep(100);}
await sleep(3000);
if(window.SHOT_SATELLITE){const m=document.getElementById('mapMode');m.value='satellite';m.dispatchEvent(new Event('change',{bubbles:true}));await sleep(10000);}
// Cursor in the middle of the lap (touch: no hover tooltip), so every lap shows its values.
const plot=[...document.querySelectorAll('canvas[id$="Plot"]')].find(c=>c.offsetParent);
if(plot){const r=plot.getBoundingClientRect();plot.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerType:'touch',clientX:r.left+52+(r.width-68)*0.47,clientY:r.top+r.height/2}));}
scrollTo(0,0);await sleep(800);
return {ok:true,map:document.getElementById('mapMode').value};
EOF
{ echo 'window.SHOT_SATELLITE=true;'; cat "$work/viewer.js"; } > "$work/satellite.js"

run prep "$work/prep.js" /
id=$(perl -ne 'print $1 if /"id" : "([0-9a-f]+)"/' "$work/prep.json.checks.json")
[[ -n $id ]] || { echo "demo session id not found" >&2; exit 1; }
run 1-compare-satellite "$work/satellite.js" "/viewer?session=$id&lapA=$id:9&lapB=$id:6&lapC=$id:4&view=compare"
grep -q '"map" : "satellite"' "$work/1-compare-satellite.json.checks.json" || { echo "satellite layer did not turn on" >&2; exit 1; }
run 2-session "$work/session.js" "/#session=$id"
run 3-lap-analysis "$work/viewer.js" "/viewer?session=$id&lapA=$id:9&view=single"
run 4-compare "$work/viewer.js" "/viewer?session=$id&lapA=$id:9&lapB=$id:6&view=compare"
for name in 1-compare-satellite 2-session 3-lap-analysis 4-compare; do
  cp "$work/$name.json.png" "$out/$name.png"
  size=$(sips -g pixelWidth -g pixelHeight "$out/$name.png" | awk '/pixel/{print $2}' | paste -sd x -)
  [[ $size == 2880x1800 ]] || { echo "$name is $size, expected 2880x1800" >&2; exit 1; }
  echo "$out/$name.png $size"
done
rm -rf "$work"
