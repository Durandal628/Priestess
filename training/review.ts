// A page on this computer for choosing which reply is hers. Every choice is saved at once. Ctrl+C to stop.
import { createServer } from "node:http";
import { addLine, FILES, fault, persona, readLines, type Candidates, type Review } from "./lib.ts";

const PORT = 8787;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const { acts } = persona();
const all = readLines<Candidates>(FILES.candidates);
const reviewed = new Map(readLines<Review>(FILES.reviews).map((r) => [r.id, r]));
if (!all.length) throw new Error("nothing to review yet: run node training/generate.ts first");

const PAGE = `<!doctype html><html lang="zh"><meta charset="utf-8"><title>哪句像她</title><style>
body{font:17px/1.7 system-ui,"Microsoft YaHei",sans-serif;max-width:720px;margin:40px auto;padding:0 20px;background:#17151f;color:#eee}
button{display:block;width:100%;text-align:left;font:inherit;color:inherit;background:#262233;border:1px solid #453c60;border-radius:10px;padding:14px 18px;margin:12px 0;cursor:pointer}
button:hover{border-color:#a78bfa}small{color:#a9a3b8}textarea{width:100%;box-sizing:border-box;font:inherit;background:#262233;color:inherit;border:1px solid #453c60;border-radius:10px;padding:12px}
#say{font-size:22px;margin:16px 0}#error{color:#ff9c9c}</style>
<small id="count"></small><div id="say"></div><div id="replies"></div>
<button id="none">0　都不像她</button>
<p><small>想改一改再用：在下面写好，按保存。动作标记要留着。</small></p>
<textarea id="own" rows="3"></textarea><button id="save">保存我写的这句</button><p id="error"></p>
<script>
let now;const $=id=>document.getElementById(id);
async function next(){now=await(await fetch("/next")).json();$("error").textContent="";$("replies").replaceChildren();$("own").value="";
$("count").textContent="已挑 "+now.done+" / "+now.total;
if(!now.item){$("say").textContent="都挑完了，可以关掉这个页面。";$("none").hidden=$("save").hidden=$("own").hidden=true;return}
$("say").textContent=(now.item.from==="viewer"?"观众：":"博士：")+now.item.say;
now.item.replies.forEach((r,i)=>{const b=document.createElement("button");b.textContent=(i+1)+"　"+r.replace(/\\[[^\\]]*\\]/g," ").trim();b.title=r;b.onclick=()=>choose(r);
b.oncontextmenu=e=>{e.preventDefault();$("own").value=r};$("replies").append(b)})}
async function choose(good){const res=await fetch("/choose",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id:now.item.id,good})});
if(res.ok)next();else $("error").textContent=await res.text()}
$("none").onclick=()=>choose(null);$("save").onclick=()=>choose($("own").value.trim());
addEventListener("keydown",e=>{if(e.target.id==="own"||!now?.item)return;if(e.key==="0")choose(null);const r=now.item.replies[+e.key-1];if(r)choose(r)});next()
</script></html>`;

createServer(async (request, response) => {
  const reply = (status: number, body: string, type = "text/plain") =>
    response.writeHead(status, { "content-type": `${type}; charset=utf-8` }).end(body);
  if (request.headers.host !== `127.0.0.1:${PORT}`) return reply(403, "local only");
  if (request.method === "GET" && request.url === "/") return reply(200, PAGE, "text/html");
  if (request.method === "GET" && request.url === "/next") {
    const item = all.find((c) => !reviewed.has(c.id)) ?? null;
    return reply(200, JSON.stringify({ item, done: reviewed.size, total: all.length }), "application/json");
  }
  if (request.method === "POST" && request.url === "/choose" && request.headers.origin === ORIGIN) {
    let body = "";
    for await (const chunk of request) body += chunk;
    let choice: { id: string; good: string | null };
    try { choice = JSON.parse(body); } catch { return reply(400, "not JSON"); }
    const item = all.find((c) => c.id === choice.id);
    if (!item) return reply(404, "unknown prompt");
    const problem = choice.good === null ? null : fault(choice.good, acts);
    if (problem) return reply(400, `这句不能用：${problem}`);
    const review: Review = { id: item.id, good: choice.good, bad: item.replies.filter((r) => r !== choice.good) };
    addLine(FILES.reviews, review);
    reviewed.set(item.id, review);
    return reply(200, "ok");
  }
  reply(404, "not found");
}).listen(PORT, "127.0.0.1", () => console.log(`Open ${ORIGIN} and choose. Keys 1 to 4 pick, 0 means none. Right-click a reply to edit it.`));
