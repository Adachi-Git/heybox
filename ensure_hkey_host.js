// 确保 hkey 签名服务能解析到可用的 Cloudflare IP。
// 背景：手机 VPN/代理的 fake-IP DNS 会把域名解析到 198.18.x.x，导致 TLS 握手被断开；
// 同时该域名的 DNS 记录可能被删除。这里直接测试真实 IP，写入 /etc/hosts，绕开 DNS。
// 用法：node ensure_hkey_host.js
const fs = require("fs");
const https = require("https");

const HOST = "hkey.qcciii.com";
const HOSTS_FILE = "/etc/hosts";
const ACCOUNT_FILE = require("path").join(__dirname, "account.env");
const EXTRA_IPS = ["104.21.15.214", "172.67.164.126", "104.16.133.229", "104.16.132.229"];

function loadAccountEnv() {
  try {
    const text = fs.readFileSync(ACCOUNT_FILE, "utf8");
    const m = text.match(/heybox_ck\s*=\s*'((?:[^']|'\\'')*)'/);
    if (m) process.env.heybox_ck = m[1].replace(/'\\''/g, "'");
    const m2 = text.match(/heybox_ck\s*=\s*"([^"]+)"/);
    if (!process.env.heybox_ck && m2) process.env.heybox_ck = m2[1];
  } catch {}
}

function currentHostsIp() {
  try {
    const lines = fs.readFileSync(HOSTS_FILE, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 2 && parts.slice(1).includes(HOST)) return parts[0];
    }
  } catch {}
  return "";
}

function setHostsIp(ip) {
  let text = "";
  try {
    text = fs.readFileSync(HOSTS_FILE, "utf8");
  } catch {}
  const lines = text.split(/\r?\n/).filter((line) => {
    const parts = line.trim().split(/\s+/);
    return !(parts.length >= 2 && parts.slice(1).includes(HOST));
  });
  const body = lines.filter((l) => l.trim()).join("\n");
  fs.writeFileSync(HOSTS_FILE, body + (body ? "\n" : "") + `${ip} ${HOST}\n`);
}

function httpsGetJson(ip, path) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: ip,
        port: 443,
        servername: HOST,
        path,
        method: "GET",
        headers: {
          Host: HOST,
          "User-Agent": "Mozilla/5.0 AppleWebKit/537.36 Chrome/41.0.2272.118 Safari/537.36 ApiMaxJia/1.0",
          Accept: "application/json",
        },
        timeout: 6000,
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve(res.statusCode === 200 ? JSON.parse(data) : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

async function resolveCloudflareIps() {
  // DoH 解析 cloudflare.com 的真实 IP；Cloudflare 的 anycast 边缘可以服务该域名
  const urls = [
    "https://dns.alidns.com/resolve?name=cloudflare.com&type=A",
    "https://cloudflare-dns.com/dns-query?name=cloudflare.com&type=A",
  ];
  const out = [];
  for (const url of urls) {
    try {
      const r = await fetch(url, { headers: { Accept: "application/dns-json" } });
      if (!r.ok) continue;
      const d = await r.json();
      for (const a of d.Answer || []) {
        if (a.type === 1 && /^\d+\.\d+\.\d+\.\d+$/.test(a.data)) out.push(a.data);
      }
    } catch {}
  }
  return out;
}

async function checkIp(ip, path) {
  if (!ip) return false;
  const data = await httpsGetJson(ip, path);
  return Boolean(data && data.status === "ok" && data.result && data.result.hkey);
}

(async () => {
  loadAccountEnv();
  if (!process.env.heybox_ck) {
    console.error("缺少 account.env，无法校验签名服务。");
    process.exit(1);
  }
  let account;
  try {
    const { HeyboxAccount } = require("./src/heybox");
    account = new HeyboxAccount(process.env.heybox_ck);
  } catch (e) {
    console.error("读取账号失败:", e.message);
    process.exit(1);
  }
  const time = Math.floor(Date.now() / 1000);
  const query = new URLSearchParams({
    mode: "request",
    path: "/task/list_v2/",
    time: String(time),
    imei: account.imei,
    heybox_id: account.heyboxId,
    os_version: account.appProfile.os_version,
  }).toString();
  const path = `/hkey?${query}`;

  const current = currentHostsIp();
  if (await checkIp(current, path)) {
    console.log("hkey 服务可用:", current);
    return;
  }

  const candidates = [...new Set([...EXTRA_IPS, ...(await resolveCloudflareIps())])];
  for (const ip of candidates) {
    if (await checkIp(ip, path)) {
      setHostsIp(ip);
      console.log("hkey 映射已更新:", ip);
      return;
    }
  }
  console.error("找不到可用的 hkey 服务 IP（候选均失败）");
  process.exit(1);
})().catch((e) => {
  console.error("ensure_hkey_host 失败:", e.message);
  process.exit(1);
});
