// Ticket + moderation bot (the server's name is "serverName" in config.json)
// Panel (select menu) -> form (modal) -> private ticket channel.
// Staff: Claim, Close, and Low / Medium / High / Urgent priority buttons (renames the channel, recolours, pings for High/Urgent).
// Closing saves an HTML transcript to the log channel and DMs it to the player. /stats shows what each staff member handled.
// Roles + channels: /setup in Discord (setup.js). Texts + rules: config.json. Token: DISCORD_TOKEN. Saved data: data/ (or DATA_DIR).
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const {
  Client, GatewayIntentBits, ChannelType, PermissionFlagsBits, EmbedBuilder, ActionRowBuilder,
  ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
  SlashCommandBuilder, AttachmentBuilder, MessageFlags, Events,
} = require('discord.js');

const config = require('./config.json');
const NAME = config.serverName;
const EPHEMERAL = MessageFlags.Ephemeral;

// ---------------------------------------------------------------------------------------------
// SAVED DATA
// ---------------------------------------------------------------------------------------------
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'tickets.json');
const setup = require('./setup')(config, DATA_DIR); // /setup: staff roles + channels, saved in setup.json
const verify = require('./verify')(config, setup); // welcome messages + the Verify button
const channels = require('./channels')(config, setup, verify); // /channels: the server's channel layout
const giveroles = require('./giveroles')(config, setup); // /setupgiveroles: ping roles + the "Get your roles" panel
let db = { counter: 0, open: {}, history: [], blacklist: {}, lastReport: 0, closedDays: [] };
function load() {
  try {
    const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    db = { counter: saved.counter || 0, open: saved.open || {}, history: saved.history || [], blacklist: saved.blacklist || {}, lastReport: saved.lastReport || 0, closedDays: saved.closedDays || [] };
  } catch { /* first start */ }
}
function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db, null, 2));
  fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
}

// ---------------------------------------------------------------------------------------------
// HELPERS
// ---------------------------------------------------------------------------------------------
const PRIORITIES = {
  none: { label: 'Not set', emoji: '⚪', color: 0x95a5a6 },
  low: { label: 'Low', emoji: '🟢', color: 0x2ecc71 },
  medium: { label: 'Medium', emoji: '🟡', color: 0xf1c40f },
  high: { label: 'High', emoji: '🟠', color: 0xe67e22 },
  urgent: { label: 'Urgent', emoji: '🔴', color: 0xe74c3c },
};
const typeById = (id) => config.types.find((t) => t.id === id);
const realIds = (ids) => (ids || []).filter((id) => /^\d{15,25}$/.test(String(id)));
const pad = (n) => String(n).padStart(4, '0');

function staffRolesFor(type) {
  if (type && type.minRank) return realIds(type.staffRoleIds); // never falls back to everyone on staff
  if (type && realIds(type.staffRoleIds).length) return realIds(type.staffRoleIds);
  if (type && type.seniorOnly && realIds(config.seniorStaffRoleIds).length) return realIds(config.seniorStaffRoleIds);
  return [...new Set([...realIds(config.staffRoleIds), ...realIds(config.seniorStaffRoleIds)])];
}
function isStaff(member, type) {
  if (!member) return false;
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
  const roles = type ? staffRolesFor(type) : [...realIds(config.staffRoleIds), ...realIds(config.seniorStaffRoleIds)];
  return roles.some((r) => member.roles.cache.has(r));
}
// HR = config.hrRoleIds (falls back to the Urgent ping roles), plus the server owner / Administrators
function isHR(member) {
  if (!member) return false;
  if (member.id === member.guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator)) return true;
  const hr = realIds(config.hrRoleIds && config.hrRoleIds.length ? config.hrRoleIds : (config.priorityPings || {}).urgent);
  return hr.some((r) => member.roles.cache.has(r));
}
// the server owner (and moderation.ownerUserIds) only - not even Administrators
function isOwner(member) {
  if (!member) return false;
  return member.id === member.guild.ownerId || realIds((config.moderation || {}).ownerUserIds).includes(member.id);
}
function slug(type) {
  return type.id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'ticket';
}
function channelName(t) {
  const type = typeById(t.typeId);
  // booster tickets keep their name whatever the priority: 💎-booster-priority-general-support-0012
  if (t.booster) {
    const label = String((type && type.label) || 'ticket').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    return `💎-booster-priority-${label}-${pad(t.number)}`;
  }
  // a type can pick its own channel name (config "channelName"), e.g. ⚪-private-server-owner-request-0012
  const name = type && type.channelName
    ? String(type.channelName).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)
    : slug(type || { id: 'ticket' });
  return `${PRIORITIES[t.priority || 'none'].emoji}-${name}-${pad(t.number)}`;
}
function fmtDuration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function ticketEmbed(t) {
  const type = typeById(t.typeId) || { label: 'Ticket', emoji: '🎫' };
  const p = PRIORITIES[t.priority || 'none'];
  const e = new EmbedBuilder()
    .setTitle(`${type.emoji} ${type.label} • Ticket #${pad(t.number)}`)
    .setColor(t.priority && t.priority !== 'none' ? p.color : config.brandColor)
    .setDescription(type.notice
      // types with a notice (config "notice"), e.g. the private server role: the notice instead of "with you shortly"
      ? `Thank you for contacting **${NAME} Support**, <@${t.userId}>. Your request has been received.\n\n⏳ **${type.notice}**`
      : `Thank you for contacting **${NAME} Support**, <@${t.userId}>. Your ticket has been received and a member of our team will be with you shortly.\n\n`
      + '**While you wait:** please add any extra details, screenshots or video evidence below. There\'s no need to ping staff; the right team has already been notified.')
    .addFields(
      { name: '👤 Opened by', value: `<@${t.userId}>`, inline: true },
      { name: '📊 Priority', value: `${p.emoji} ${p.label}`, inline: true },
      { name: '🙋 Assigned to', value: t.claimedBy ? `<@${t.claimedBy}>` : '*Awaiting a staff member*', inline: true },
    )
    .setFooter({ text: `${NAME} Support • Please keep this ticket respectful and on topic` })
    .setTimestamp(t.openedAt);
  if (t.userAvatar) e.setAuthor({ name: t.userTag || 'Ticket', iconURL: t.userAvatar });
  for (const a of t.answers || []) {
    e.addFields({ name: a.label.slice(0, 256), value: ('>>> ' + (a.value || '-')).slice(0, 1024) });
  }
  return e;
}

// || "needs attention" messages for High / Urgent (in the ticket + the alert channel) with a Claim Priority button ||
function attentionEmbed(t, p, setById, inTicket) {
  const type = typeById(t.typeId) || { label: 'Ticket', emoji: '🎫' };
  if (inTicket) {
    // what the member sees in their ticket
    const team = t.priority === 'urgent' ? 'HR team' : 'senior staff team';
    return new EmbedBuilder()
      .setTitle(`${p.emoji} Ticket Escalated • ${p.label} Priority`)
      .setColor(p.color)
      .setDescription(`Your ticket has been escalated and forwarded to our **${team}**. A team member will be with you as soon as possible.\n\n`
        + 'Thank you for your patience. There\'s no need to ping anyone; the right people have already been notified.')
      .addFields(
        { name: '📊 Priority', value: `${p.emoji} ${p.label}`, inline: true },
        { name: '🛠️ Escalated by', value: `<@${setById}>`, inline: true },
      )
      .setFooter({ text: `${NAME} Support • Staff: press Claim Priority to take this ticket` })
      .setTimestamp();
  }
  // what HR / staff see in the alert channel
  return new EmbedBuilder()
    .setTitle(`${p.emoji} ${p.label} ticket needs attention`)
    .setColor(p.color)
    .setDescription(`${type.emoji} **${type.label} • Ticket #${pad(t.number)}** → <#${t.channelId}>\n`
      + 'Press **Claim Priority** to take it. The priority clears as soon as someone is on it.')
    .addFields(
      { name: '👤 Opened by', value: `<@${t.userId}>`, inline: true },
      { name: '📊 Priority', value: `${p.emoji} ${p.label}`, inline: true },
      { name: '🛠️ Set by', value: `<@${setById}>`, inline: true },
    )
    .setTimestamp();
}
function attentionButtons(t, guildId, withJump) {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`prioclaim:${t.channelId}`).setLabel('Claim Priority').setEmoji('✋').setStyle(ButtonStyle.Success),
  );
  if (withJump) {
    row.addComponents(new ButtonBuilder().setLabel('Go to ticket').setEmoji('🎫').setStyle(ButtonStyle.Link)
      .setURL(`https://discord.com/channels/${guildId}/${t.channelId}`));
  }
  return [row];
}
// take the Claim Priority buttons off the old alerts (handledBy = who claimed it, or null when the priority changed)
async function clearAttention(client, t, handledBy) {
  for (const a of t.attention || []) {
    try {
      const ch = await client.channels.fetch(a.channelId);
      const msg = await ch.messages.fetch(a.messageId);
      if (handledBy && a.channelId === t.channelId) {
        // the member's view: their ticket now has someone on it
        await msg.edit({
          content: null,
          embeds: [new EmbedBuilder().setTitle('✅ Ticket Assigned').setColor(0x2ecc71)
            .setDescription(`Your ticket has been assigned to <@${handledBy.id}>, who will be assisting you from here.`)
            .setFooter({ text: `${NAME} Support` }).setTimestamp()],
          components: [], allowedMentions: { parse: [] },
        });
      } else if (handledBy) {
        await msg.edit({
          content: `✅ **${handledBy.name}** claimed the priority and is handling this ticket.`,
          embeds: [EmbedBuilder.from(msg.embeds[0] || {}).setTitle('✅ Handled').setColor(0x2ecc71)
            .setDescription(`<#${t.channelId}> is being handled by <@${handledBy.id}>.`)],
          components: [], allowedMentions: { parse: [] },
        });
      } else {
        await msg.edit({ components: [], embeds: msg.embeds.map((e) => EmbedBuilder.from(e).setTitle('Priority changed').setColor(0x95a5a6)) });
      }
    } catch { /* deleted */ }
  }
  t.attention = [];
}
function ticketButtons(t) {
  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticket:claim').setLabel(t.claimedBy ? 'Unclaim' : 'Claim').setEmoji('🙋').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('ticket:close').setLabel('Close').setEmoji('🔒').setStyle(ButtonStyle.Danger),
  );
  const row2 = new ActionRowBuilder().addComponents(
    ...['low', 'medium', 'high', 'urgent'].map((k) =>
      new ButtonBuilder()
        .setCustomId(`ticket:prio:${k}`)
        .setLabel(PRIORITIES[k].label)
        .setEmoji(PRIORITIES[k].emoji)
        .setStyle(t.priority === k ? ButtonStyle.Primary : ButtonStyle.Secondary)),
  );
  // request tickets (config "review", e.g. the private server role): Accept gives the role, Deny turns it down.
  // Everyone in the ticket sees the buttons; only staff can press them. After a decision they show the result.
  const type = typeById(t.typeId);
  if (type && type.review) {
    const r = t.reviewed;
    const row3 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('ticket:review:accept').setEmoji('✅').setStyle(ButtonStyle.Success)
        .setLabel(r ? (r.result === 'accepted' ? 'Accepted' : 'Accept') : 'Accept (staff)').setDisabled(!!r),
      new ButtonBuilder().setCustomId('ticket:review:deny').setEmoji('❌').setStyle(ButtonStyle.Danger)
        .setLabel(r ? (r.result === 'denied' ? 'Denied' : 'Deny') : 'Deny (staff)').setDisabled(!!r),
    );
    return [row1, row2, row3];
  }
  return [row1, row2];
}
async function refreshTicketMessage(channel, t) {
  try {
    const msg = await channel.messages.fetch(t.messageId);
    await msg.edit({ embeds: [ticketEmbed(t)], components: ticketButtons(t) });
  } catch (err) {
    console.warn('[tickets] could not update ticket message:', err.message);
  }
}
// Discord only allows 2 channel renames per 10 minutes - fail fast instead of waiting (see client rest options)
async function tryRename(channel, name) {
  if (channel.name === name) return true;
  try {
    await channel.setName(name);
    return true;
  } catch (err) {
    console.warn('[tickets] rename skipped:', err.message);
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// TRANSCRIPTS
// ---------------------------------------------------------------------------------------------
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
async function fetchAll(channel) {
  const all = [];
  let before;
  for (let i = 0; i < 50; i++) { // up to 5000 messages
    const batch = await channel.messages.fetch({ limit: 100, before });
    if (batch.size === 0) break;
    all.push(...batch.values());
    before = batch.last().id;
    if (batch.size < 100) break;
  }
  return all.reverse();
}
// transcripts are kept as web pages: DATA_DIR/transcripts/<id>.html, shown at <public address>/t/<id>
// (the id has a random part so nobody can guess other tickets' links)
const TRANSCRIPT_DIR = path.join(DATA_DIR, 'transcripts');
function publicBase() {
  const raw = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '');
  return raw ? raw.replace(/\/+$/, '') : null;
}
function saveTranscript(t, html) {
  const base = publicBase();
  if (!base) return null;
  try {
    fs.mkdirSync(TRANSCRIPT_DIR, { recursive: true });
    const id = `${pad(t.number)}-${crypto.randomBytes(9).toString('hex')}`;
    fs.writeFileSync(path.join(TRANSCRIPT_DIR, id + '.html'), html);
    return `${base}/t/${id}`;
  } catch (err) {
    console.warn('[tickets] could not save transcript page:', err.message);
    return null;
  }
}
// shows the saved transcript pages (only when the host gives the bot a web address)
function startWebServer() {
  const port = Number(process.env.PORT) || 0;
  if (!port) return;
  http.createServer((req, res) => {
    const m = /^\/t\/(\d{4,}-[a-f0-9]{18})\/?$/.exec((req.url || '').split('?')[0]);
    if (m) {
      const file = path.join(TRANSCRIPT_DIR, m[1] + '.html');
      if (fs.existsSync(file)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex', 'Cache-Control': 'private, max-age=300' });
        return fs.createReadStream(file).pipe(res);
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('This transcript no longer exists.');
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`${NAME} bot is online.`);
  }).listen(port, () => console.log(`[tickets] transcript pages on port ${port} (${publicBase() || 'no public address yet'})`));
}
function transcriptText(t, messages) {
  const type = typeById(t.typeId) || { label: 'Ticket' };
  const lines = [`${NAME} Support - ${type.label} - Ticket #${pad(t.number)}`, `Opened ${new Date(t.openedAt).toUTCString()}`, ''];
  for (const m of messages) {
    const time = new Date(m.createdTimestamp).toISOString().replace('T', ' ').slice(0, 16);
    let text = m.content || '';
    for (const e of m.embeds) text += (text ? ' ' : '') + `[${[e.title, e.description].filter(Boolean).join(': ').replace(/\n+/g, ' ').slice(0, 300)}]`;
    for (const a of m.attachments.values()) text += (text ? ' ' : '') + `[file: ${a.name} ${a.url}]`;
    lines.push(`[${time} UTC] ${m.author.tag}${m.author.bot ? ' (bot)' : ''}: ${text || '(no text)'}`);
  }
  return lines.join('\n');
}
// the transcript web page (Appy style): ticket info on the left, the whole conversation on the right
function transcriptHtml(channel, t, messages, info) {
  const type = typeById(t.typeId) || { label: 'Ticket', emoji: '🎫' };
  const names = new Map(); // user id -> name, for showing <@id> mentions as @name
  for (const m of messages) {
    names.set(m.author.id, m.author.username);
    for (const u of m.mentions.users.values()) names.set(u.id, u.username);
  }
  const roleNames = new Map(channel.guild.roles.cache.map((r) => [r.id, r.name]));
  const fmt = (s) => esc(s)
    .replace(/&lt;@!?(\d+)&gt;/g, (_, id) => `<span class="men">@${esc(names.get(id) || 'user')}</span>`)
    .replace(/&lt;@&amp;(\d+)&gt;/g, (_, id) => `<span class="men">@${esc(roleNames.get(id) || 'role')}</span>`)
    .replace(/&lt;#(\d+)&gt;/g, (_, id) => `<span class="men">#${esc((channel.guild.channels.cache.get(id) || {}).name || 'channel')}</span>`)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/(^|\n)-# (.*)/g, '$1<small>$2</small>')
    .replace(/(^|\n)&gt;&gt;&gt; ([\s\S]*)/g, '$1<span class="q">$2</span>')
    .replace(/\n/g, '<br>');
  const ago = (ms) => new Date(ms).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/New_York' }) + ' ET';
  const people = new Map();
  for (const m of messages) if (!people.has(m.author.id)) people.set(m.author.id, m.author);
  const rows = messages.map((m) => {
    const parts = [];
    if (m.content) parts.push(`<div class="c">${fmt(m.content)}</div>`);
    for (const e of m.embeds) {
      const color = e.hexColor || '#5865f2';
      parts.push(`<div class="e" style="border-color:${esc(color)}">${e.title ? `<div class="et">${fmt(e.title)}</div>` : ''}`
        + `${e.description ? `<div>${fmt(e.description)}</div>` : ''}`
        + `${(e.fields || []).map((f) => `<div class="ef"><b>${fmt(f.name)}</b><br>${fmt(f.value)}</div>`).join('')}</div>`);
    }
    for (const a of m.attachments.values()) {
      if ((a.contentType || '').startsWith('image/')) parts.push(`<a href="${esc(a.url)}"><img class="img" src="${esc(a.url)}"></a>`);
      else parts.push(`<div class="a">📎 <a href="${esc(a.url)}">${esc(a.name)}</a></div>`);
    }
    return `<div class="m"><img class="av" src="${esc(m.author.displayAvatarURL({ size: 64 }))}"><div>`
      + `<span class="n">${esc(m.author.username)}</span>${m.author.bot ? '<span class="bot">APP</span>' : ''}`
      + `<span class="t">${ago(m.createdTimestamp)}</span>${parts.join('') || '<div class="c dim">(no text)</div>'}</div></div>`;
  }).join('\n');
  const row = (k, v) => `<div class="row"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  const opener = people.get(t.userId);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ticket #${pad(t.number)} • ${esc(channel.guild.name)}</title><style>
*{box-sizing:border-box}body{background:#1e1f22;color:#dbdee1;font-family:'gg sans','Segoe UI',Arial,sans-serif;margin:0}
.wrap{display:flex;gap:16px;max-width:1300px;margin:0 auto;padding:24px}
.side{width:340px;flex-shrink:0;background:#2b2d31;border-radius:10px;padding:20px;align-self:flex-start;position:sticky;top:24px}
.side h1{font-size:20px;margin:0}.side .g{color:#949ba4;margin:4px 0 16px}
.row{border-top:1px solid #3f4147;padding:12px 0}.k{font-weight:700;color:#fff;margin-bottom:4px}.v{color:#dbdee1;word-break:break-word}
.v small{color:#949ba4}.pp{display:inline-flex;align-items:center;gap:8px}.pp img{width:24px;height:24px;border-radius:50%}
.stack img{width:28px;height:28px;border-radius:50%;margin-right:-6px;border:2px solid #2b2d31}
.chat{flex:1;background:#313338;border-radius:10px;padding:16px 20px;min-width:0}
.m{display:flex;gap:14px;padding:8px 0}.av{width:40px;height:40px;border-radius:50%;flex-shrink:0}
.n{font-weight:600;color:#fff;margin-right:6px}.bot{background:#5865f2;color:#fff;font-size:10px;padding:1px 5px;border-radius:4px;margin-right:6px}
.t{color:#949ba4;font-size:12px}.c{margin-top:2px;line-height:1.4}.dim{color:#6d6f78}.men{background:#3c4270;color:#c9cdfb;border-radius:3px;padding:0 2px}
.q{display:block;border-left:3px solid #4e5058;padding-left:10px}small{color:#949ba4;font-size:12px}
.e{border-left:4px solid;background:#2b2d31;padding:10px 14px;margin-top:6px;border-radius:4px;max-width:560px}.et{font-weight:700;color:#fff;margin-bottom:4px}
.ef{margin-top:8px}.a{margin-top:4px}.a a{color:#00a8fc}.img{max-width:400px;max-height:300px;border-radius:6px;margin-top:6px;display:block}
@media(max-width:800px){.wrap{flex-direction:column}.side{width:auto;position:static}}
</style></head><body><div class="wrap">
<div class="side"><h1>${esc(type.emoji)} ${esc(type.label)}</h1><div class="g">${esc(channel.guild.name)}</div>
${row('Ticket ID', '#' + pad(t.number))}
${row('Opened by', opener ? `<span class="pp"><img src="${esc(opener.displayAvatarURL({ size: 32 }))}">${esc(opener.username)}</span><br><small>${t.userId}</small>` : `<small>${t.userId}</small>`)}
${row('Opened at', ago(t.openedAt))}
${row('Closed by', `${esc(info.closerName)}<br><small>${info.closerId}</small>`)}
${row('Closed at', ago(info.closedAt))}
${row('Close reason', esc(info.reason || 'No reason provided'))}
${row('Members', `<span class="stack">${[...people.values()].slice(0, 12).map((u) => `<img title="${esc(u.username)}" src="${esc(u.displayAvatarURL({ size: 32 }))}">`).join('')}</span>`)}
${row('Messages', String(messages.length))}
</div><div class="chat">${rows}</div></div></body></html>`;
}

// ---------------------------------------------------------------------------------------------
// RECOVERY: if the saved list was lost (restart without a volume), rebuild a ticket from its channel
// (topic "<Type> ticket #0007 opened by name (userId)" + the bot's first message in it)
// ---------------------------------------------------------------------------------------------
const TOPIC_RE = /^(.*) ticket #(\d+) opened by .* \((\d{15,25})\)$/;
async function recoverTicket(channel) {
  if (!channel || channel.type !== ChannelType.GuildText) return null;
  if (db.open[channel.id]) return db.open[channel.id];
  const m = TOPIC_RE.exec(channel.topic || '');
  if (!m) return null;
  const type = config.types.find((x) => x.label === m[1]);
  const t = {
    number: Number(m[2]), typeId: type ? type.id : 'general', userId: m[3], priority: 'none', claimedBy: null,
    openedAt: channel.createdTimestamp, firstStaffReplyAt: null, answers: [], channelId: channel.id, attention: [],
  };
  const pr = Object.entries(PRIORITIES).find(([k, v]) => k !== 'none' && channel.name.startsWith(v.emoji));
  if (pr) t.priority = pr[0];
  if (channel.name.includes('booster-priority')) t.booster = true;
  try {
    const first = await channel.messages.fetch({ after: '0', limit: 10 });
    const mine = [...first.values()]
      .filter((x) => x.author.id === channel.client.user.id && x.embeds.length && x.components.length)
      .sort((a, b) => a.createdTimestamp - b.createdTimestamp)[0];
    if (mine) {
      const e = mine.embeds[0];
      t.messageId = mine.id;
      t.userTag = e.author && e.author.name;
      t.userAvatar = e.author && e.author.iconURL;
      const fields = e.fields || [];
      const assigned = fields.find((f) => /Assigned to|Claimed by/.test(f.name));
      const who = assigned && /<@(\d+)>/.exec(assigned.value);
      if (who) t.claimedBy = who[1];
      t.answers = fields.filter((f) => !/Opened by|Priority|Assigned to|Claimed by/.test(f.name))
        .map((f) => ({ label: f.name, value: String(f.value).replace(/^>>> /, '') }));
    }
  } catch { /* can't read history */ }
  db.open[channel.id] = t;
  db.counter = Math.max(db.counter, t.number);
  save();
  console.log(`[tickets] recovered ticket #${pad(t.number)} (${channel.name})`);
  return t;
}

// ---------------------------------------------------------------------------------------------
// OPEN / CLOSE
// ---------------------------------------------------------------------------------------------
async function openTicket(interaction, type, answers) {
  const guild = interaction.guild;
  const user = interaction.user;
  const staffRoles = staffRolesFor(type).filter((r) => guild.roles.cache.has(r));
  const view = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks];
  // server boosters (config.boosterRoleIds, or Discord's own boost status) start at High priority
  const member = interaction.member;
  const booster = !!member && (!!member.premiumSince || realIds(config.boosterRoleIds).some((r) => member.roles.cache.has(r)));
  db.counter += 1;
  const t = {
    number: db.counter, typeId: type.id, userId: user.id, priority: booster ? 'high' : 'none', claimedBy: null,
    openedAt: Date.now(), firstStaffReplyAt: null, answers, booster,
  };
  const parentId = realIds([type.categoryId])[0] || realIds([config.defaultCategoryId])[0] || null;
  const channel = await guild.channels.create({
    name: channelName(t),
    type: ChannelType.GuildText,
    parent: parentId,
    topic: `${type.label} ticket #${pad(t.number)} opened by ${user.tag} (${user.id})`,
    permissionOverwrites: [
      { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
      { id: user.id, allow: view },
      { id: interaction.client.user.id, allow: [...view, PermissionFlagsBits.ManageChannels] },
      ...staffRoles.map((r) => ({ id: r, allow: view })),
    ],
  });
  t.channelId = channel.id;
  t.userTag = user.tag;
  t.userAvatar = user.displayAvatarURL({ size: 128 });
  // ping the staff who handle this kind of ticket (type.openPings, else config.openPings)
  const openPings = realIds(type.minRank || (type.openPings && type.openPings.length) ? type.openPings : config.openPings);
  const msg = await channel.send({
    content: `<@${user.id}>${openPings.length ? ' • ' + openPings.map((r) => `<@&${r}>`).join(' ') : ''}`,
    embeds: [ticketEmbed(t)],
    components: ticketButtons(t),
    allowedMentions: { users: [user.id], roles: openPings },
  });
  t.messageId = msg.id;
  db.open[channel.id] = t;
  if (booster) await boosterPriority(channel, t, staffRoles);
  save();
  return channel;
}

// booster ticket: ping every staff role that can see this ticket + a High "needs attention" alert (same Claim Priority flow)
async function boosterPriority(channel, t, staffRoles) {
  const p = PRIORITIES.high;
  const line = `💎 **Server Booster ticket** - automatically set to ${p.emoji} **High** priority ${staffRoles.map((r) => `<@&${r}>`).join(' ')}`;
  const inTicketEmbed = new EmbedBuilder()
    .setTitle(`💎 Booster Priority • ${p.label}`)
    .setColor(0xf47fff)
    .setDescription(`Thank you for boosting ${NAME}, <@${t.userId}>! As a **Server Booster** your ticket has been moved to **High priority** and our staff team has been notified.\n\n`
      + 'A team member will be with you as soon as possible. There\'s no need to ping anyone.')
    .setFooter({ text: `${NAME} Support • Staff: press Claim Priority to take this ticket` })
    .setTimestamp();
  t.attention = [];
  try {
    const m = await channel.send({ content: line, embeds: [inTicketEmbed], components: attentionButtons(t, channel.guildId, false), allowedMentions: { roles: staffRoles } });
    t.attention.push({ channelId: channel.id, messageId: m.id });
  } catch (err) {
    console.warn('[tickets] booster priority message failed:', err.message);
  }
  const alertId = realIds([config.priorityAlertChannelId])[0];
  if (!alertId) return;
  try {
    const alert = await channel.client.channels.fetch(alertId);
    const m = await alert.send({
      content: `💎 Server Booster ticket - ${p.emoji} **High** priority`,
      embeds: [attentionEmbed(t, p, t.userId).setTitle(`💎 Booster ticket needs attention`).spliceFields(2, 1, { name: '💎 Reason', value: 'Server Booster', inline: true })],
      components: attentionButtons(t, channel.guildId, true),
      allowedMentions: { parse: [] },
    });
    t.attention.push({ channelId: alertId, messageId: m.id });
  } catch (err) {
    console.warn('[tickets] booster priority alert failed:', err.message);
  }
}

async function closeTicket(channel, closer, reason) {
  const t = db.open[channel.id];
  if (!t) return false;
  delete db.open[channel.id]; // no double closes
  if ((t.attention || []).length) await clearAttention(channel.client, t, null);
  const type = typeById(t.typeId) || { label: 'Ticket', emoji: '🎫' };
  await channel.send({ content: `🔒 Ticket closed by <@${closer.id}>${reason ? ` - ${reason}` : ''}. Deleting in ${config.closeDelaySeconds} seconds...`, allowedMentions: { parse: [] } });

  const closedAt = Date.now();
  const closerMember = await channel.guild.members.fetch(closer.id).catch(() => null);
  const info = { closerName: closerMember ? closerMember.displayName : closer.username, closerId: closer.id, closedAt, reason };

  // the transcript: a web page on the bot's own address (View transcript button), or a file if it has no address
  let url = null;
  let files = () => [];
  try {
    const messages = await fetchAll(channel);
    const html = transcriptHtml(channel, t, messages, info);
    url = saveTranscript(t, html);
    if (!url) {
      const txt = transcriptText(t, messages);
      files = () => [
        new AttachmentBuilder(Buffer.from(txt, 'utf8'), { name: `transcript-${pad(t.number)}.txt` }),
        new AttachmentBuilder(Buffer.from(html, 'utf8'), { name: `transcript-${pad(t.number)}.html` }),
      ];
    }
    const typed = messages.filter((m) => !m.author.bot);
    if (typed.length && typed.every((m) => !m.content && m.attachments.size === 0)) {
      console.warn('[tickets] transcript has no message text - turn ON "Message Content Intent" in the Discord Developer Portal (Bot page)');
    }
  } catch (err) {
    console.warn('[tickets] transcript failed:', err.message);
  }

  // "Ticket Closed" card (Appy style)
  const rel = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;
  const openReason = (t.answers || []).length ? t.answers[t.answers.length - 1].value : '';
  const code = (s) => '```' + String(s || 'N/A').replace(/```/g, "'''").slice(0, 1000) + '```';
  const summary = new EmbedBuilder()
    .setTitle('Ticket Closed')
    .setColor(config.brandColor)
    .setDescription(`The ticket from the server **${channel.guild.name}** was closed.${url ? ` It can be [viewed here](${url}).` : ' The transcript is attached.'}`)
    .addFields(
      { name: 'Ticket ID', value: `\`${pad(t.number)}\``, inline: true },
      { name: 'Category', value: `${type.emoji} ${type.label}`, inline: true },
      { name: 'Opened at', value: rel(t.openedAt), inline: true },
      { name: 'Closed at', value: rel(closedAt), inline: true },
      { name: 'Opened by', value: `<@${t.userId}>${t.userTag ? ` (${t.userTag})` : ''}`, inline: true },
      { name: 'Closed by', value: `<@${closer.id}>`, inline: true },
      { name: 'Assigned to', value: t.claimedBy ? `<@${t.claimedBy}>` : 'Nobody', inline: true },
      { name: 'Open for', value: fmtDuration(closedAt - t.openedAt), inline: true },
      { name: 'First staff reply', value: t.firstStaffReplyAt ? fmtDuration(t.firstStaffReplyAt - t.openedAt) : 'None', inline: true },
      { name: 'Open reason', value: code(openReason) },
      { name: 'Close reason', value: code(reason || 'No reason provided.') },
    )
    .setFooter({ text: `${NAME} Support` })
    .setTimestamp(closedAt);
  const components = url ? [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setLabel('View transcript').setEmoji('📄').setStyle(ButtonStyle.Link).setURL(url))] : [];

  const logId = realIds([config.logChannelId])[0];
  if (logId) {
    try {
      const log = await channel.client.channels.fetch(logId);
      const forStaff = EmbedBuilder.from(summary.toJSON());
      if ((t.notes || []).length) {
        forStaff.addFields({ name: '🔒 Staff notes (staff only)', value: t.notes.map((n) => `<@${n.by}>: ${n.text}`).join('\n').slice(0, 1024) });
      }
      await log.send({ embeds: [forStaff], components, files: files() });
    } catch (err) {
      console.warn('[tickets] log channel failed:', err.message);
    }
  }
  try {
    const user = await channel.client.users.fetch(t.userId);
    // ask the player to rate the help they got (shows in /stats and /activity)
    const rate = new ActionRowBuilder().addComponents([1, 2, 3, 4, 5].map((n) =>
      new ButtonBuilder().setCustomId(`rate:${t.number}:${n}`).setLabel('⭐'.repeat(n)).setStyle(n >= 4 ? ButtonStyle.Success : ButtonStyle.Secondary)));
    await user.send({ embeds: [summary], components, files: files() });
    if (t.claimedBy) {
      await user.send({ embeds: [new EmbedBuilder().setColor(config.brandColor).setTitle('How did we do?')
        .setDescription('Please rate the support you received on this ticket. Your feedback helps us improve.')], components: [rate] });
    }
  } catch { /* DMs closed */ }

  db.history.push({
    number: t.number, typeId: t.typeId, userId: t.userId, claimedBy: t.claimedBy, closedBy: closer.id,
    priority: t.priority, openedAt: t.openedAt, closedAt, firstStaffReplyAt: t.firstStaffReplyAt, rating: null,
  });
  if (db.history.length > 20000) db.history.splice(0, db.history.length - 20000);
  save();
  setTimeout(() => channel.delete(`Ticket #${pad(t.number)} closed`).catch(() => {}), config.closeDelaySeconds * 1000);
  return true;
}

// Low / Medium: a note in the ticket. High / Urgent: "Priority set to Urgent by Wisp @pings" + a "needs attention"
// box with a Claim Priority button, in the ticket AND the alert channel (config.priorityAlertChannelId)
async function setPriority(interaction, channel, t, level) {
  if ((t.attention || []).length) await clearAttention(channel.client, t, null); // alerts for the old priority
  t.priority = level;
  save();
  const renamed = await tryRename(channel, channelName(t));
  await refreshTicketMessage(channel, t);
  const p = PRIORITIES[level];
  const who = interaction.member?.displayName || interaction.user.username;
  const important = level === 'high' || level === 'urgent';
  const pings = important ? realIds((config.priorityPings || {})[level]) : [];
  const line = `${p.emoji} Priority set to **${p.label}** by **${who}**${pings.length ? ' ' + pings.map((r) => `<@&${r}>`).join(' ') : ''}`;
  const note = renamed ? '' : '\n-# The channel name will catch up in a few minutes (Discord only allows 2 renames every 10 minutes).';
  if (!important) {
    await channel.send({ content: line + note, allowedMentions: { parse: [] } });
    return;
  }
  t.attention = [];
  const inTicket = await channel.send({
    content: line + note,
    embeds: [attentionEmbed(t, p, interaction.user.id, true)],
    components: attentionButtons(t, channel.guildId, false),
    allowedMentions: { roles: pings },
  });
  t.attention.push({ channelId: channel.id, messageId: inTicket.id });
  const alertId = realIds([config.priorityAlertChannelId])[0];
  if (alertId) {
    try {
      const alert = await channel.client.channels.fetch(alertId);
      const m = await alert.send({
        content: line,
        embeds: [attentionEmbed(t, p, interaction.user.id)],
        components: attentionButtons(t, channel.guildId, true),
        allowedMentions: { roles: pings },
      });
      t.attention.push({ channelId: alertId, messageId: m.id });
    } catch (err) {
      console.warn('[tickets] priority alert failed (can the bot post in the alert channel?):', err.message);
    }
  }
  save();
}

// Claim Priority button (in the ticket or the alert channel): you take the ticket and its priority is cleared.
// (Claiming never locks the ticket - every staff member who can see it can still talk in it.)
async function claimPriority(interaction, ticketChannelId) {
  let t = db.open[ticketChannelId];
  if (!t) t = await recoverTicket(await interaction.client.channels.fetch(ticketChannelId).catch(() => null));
  if (!t) {
    return interaction.update({ components: [], content: '~~' + (interaction.message.content || '').slice(0, 1900) + '~~\nThis ticket is already closed.' }).catch(() => {});
  }
  const type = typeById(t.typeId);
  if (!isStaff(interaction.member, type)) {
    return interaction.reply({ content: 'Only staff who handle this kind of ticket can claim it.', flags: EPHEMERAL });
  }
  await interaction.deferUpdate();
  const name = interaction.member?.displayName || interaction.user.username;
  t.claimedBy = interaction.user.id;
  t.priority = 'none';
  const hadTicketNotice = (t.attention || []).some((a) => a.channelId === ticketChannelId);
  await clearAttention(interaction.client, t, { id: interaction.user.id, name });
  save();
  const channel = await interaction.client.channels.fetch(ticketChannelId).catch(() => null);
  if (!channel) return;
  await tryRename(channel, channelName(t));
  await refreshTicketMessage(channel, t);
  if (!hadTicketNotice) { // (the escalation message normally turns into "Ticket Assigned" - only post one if it's gone)
    await channel.send({ embeds: [new EmbedBuilder().setTitle('✅ Ticket Assigned').setColor(0x2ecc71)
      .setDescription(`Your ticket has been assigned to <@${interaction.user.id}>, who will be assisting you from here.`)
      .setFooter({ text: `${NAME} Support` }).setTimestamp()], allowedMentions: { parse: [] } });
  }
  if (interaction.channelId !== ticketChannelId) {
    interaction.followUp({ content: `You're on it: <#${ticketChannelId}>`, flags: EPHEMERAL }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------
// COMMANDS
// ---------------------------------------------------------------------------------------------
const priorityChoices = ['low', 'medium', 'high', 'urgent'].map((k) => ({ name: PRIORITIES[k].label, value: k }));
const commands = [
  new SlashCommandBuilder().setName('panel').setDescription('Post the ticket panel in this channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName('ticket').setDescription('Ticket tools (use inside a ticket)')
    .addSubcommand((s) => s.setName('add').setDescription('Add someone to this ticket')
      .addUserOption((o) => o.setName('user').setDescription('Who to add').setRequired(true)))
    .addSubcommand((s) => s.setName('remove').setDescription('Remove someone from this ticket')
      .addUserOption((o) => o.setName('user').setDescription('Who to remove').setRequired(true)))
    .addSubcommand((s) => s.setName('close').setDescription('Close this ticket')
      .addStringOption((o) => o.setName('reason').setDescription('Why it was closed').setMaxLength(300)))
    .addSubcommand((s) => s.setName('priority').setDescription('Set this ticket\'s priority')
      .addStringOption((o) => o.setName('level').setDescription('Priority').setRequired(true).addChoices(...priorityChoices)))
    .addSubcommand((s) => s.setName('claim').setDescription('Claim or unclaim this ticket'))
    .addSubcommand((s) => s.setName('note').setDescription('Add a staff-only note (the player never sees it)')
      .addStringOption((o) => o.setName('text').setDescription('The note').setRequired(true).setMaxLength(400)))
    .addSubcommand((s) => s.setName('notes').setDescription('See the staff notes on this ticket'))
    .addSubcommand((s) => s.setName('hronly').setDescription('HR only: hide this ticket from every staff member except HR'))
    .addSubcommand((s) => s.setName('unhronly').setDescription('HR only: let the normal staff team see this ticket again')),
  new SlashCommandBuilder().setName('blacklist').setDescription('Stop someone from opening tickets')
    .addSubcommand((s) => s.setName('add').setDescription('Block someone from opening tickets')
      .addUserOption((o) => o.setName('user').setDescription('Who').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Why').setRequired(true).setMaxLength(300)))
    .addSubcommand((s) => s.setName('remove').setDescription('Let them open tickets again')
      .addUserOption((o) => o.setName('user').setDescription('Who').setRequired(true)))
    .addSubcommand((s) => s.setName('list').setDescription('Everyone who is blocked')),
  new SlashCommandBuilder().setName('activity').setDescription('Staff activity report for promotions (HR only)')
    .addIntegerOption((o) => o.setName('days').setDescription('How many days back (default 7)').setMinValue(1).setMaxValue(90)),
  new SlashCommandBuilder().setName('stats').setDescription('Ticket stats (HR only)')
    .addUserOption((o) => o.setName('member').setDescription('One staff member (leave empty for the leaderboard)'))
    .addIntegerOption((o) => o.setName('days').setDescription('How many days back (default 30)').setMinValue(1).setMaxValue(365)),
  new SlashCommandBuilder().setName('tickets').setDescription('Owner only: close or reopen tickets and schedule closed days')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
].map((c) => c.setDMPermission(false).toJSON());

function panelMessage() {
  const e = new EmbedBuilder()
    .setTitle(config.panel.title.replace('{server}', NAME))
    .setDescription(config.panel.description)
    .setColor(config.brandColor)
    .addFields(config.types.map((t) => ({ name: `${t.emoji} ${t.label}`, value: t.description || '​', inline: true })))
    .setFooter({ text: `${NAME} Support • Tickets are handled in order of priority` });
  if (config.panel.image) e.setImage(config.panel.image);
  const menu = new StringSelectMenuBuilder()
    .setCustomId('ticket:open')
    .setPlaceholder(config.panel.placeholder || 'Select a ticket type')
    .addOptions(config.types.map((t) => ({ label: t.label, value: t.id, description: (t.description || '').slice(0, 100), emoji: t.emoji })));
  return { embeds: [e], components: [new ActionRowBuilder().addComponents(menu)] };
}

// ---------------------------------------------------------------------------------------------
// CLOSED DAYS (/tickets, owner only): db.closedDays = list of days like "2026-11-26".
// No new tickets can be opened on those days and tickets come back by themselves at midnight
// (config.timeZone, default Eastern). Tickets that are already open keep working.
// ---------------------------------------------------------------------------------------------
const TIME_ZONE = config.timeZone || 'America/New_York';
const dayKey = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
const dayLabel = (ms) => new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, weekday: 'long', month: 'short', day: 'numeric' }).format(ms);
// the start of the next day (searched for instead of adding 24h, because of daylight saving)
function nextMidnight(ms) {
  const today = dayKey(ms);
  let lo = ms;
  let hi = ms + 26 * 3600000;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayKey(mid) === today) lo = mid; else hi = mid;
  }
  return hi;
}
const isClosedDay = (ms) => db.closedDays.includes(dayKey(ms));
// when tickets open again: closed days in a row count as one closure
function reopensAt(ms) {
  let at = ms;
  while (isClosedDay(at)) at = nextMidnight(at);
  return at;
}
// today + the next 24 days (a select menu holds 25 options)
function upcomingDays(now) {
  const days = [];
  let at = now;
  for (let i = 0; i < 25; i++) {
    days.push({ key: dayKey(at), label: i === 0 ? `Today (${dayLabel(at)})` : dayLabel(at), at });
    at = nextMidnight(at);
  }
  return days;
}
function closedNotice(now) {
  const at = Math.floor(reopensAt(now) / 1000);
  return `🔴 **Tickets are closed right now.** They open again <t:${at}:F> (<t:${at}:R>).`;
}
function ticketMenu() {
  const now = Date.now();
  const days = upcomingDays(now);
  const closed = isClosedDay(now);
  const scheduled = days.filter((d) => d.at !== now && db.closedDays.includes(d.key));
  const e = new EmbedBuilder()
    .setTitle('Ticket Hours')
    .setColor(closed ? 0xe74c3c : 0x2ecc71)
    .setDescription(closed ? closedNotice(now) : '🟢 **Tickets are open.**')
    .addFields({ name: 'Scheduled closed days', value: scheduled.length ? scheduled.map((d) => `• ${d.label}`).join('\n') : 'None' })
    .setFooter({ text: 'Open tickets keep working • New tickets are blocked on closed days' });
  const toggle = new ButtonBuilder().setCustomId(closed ? 'ticketmenu:reopen' : 'ticketmenu:close');
  if (closed) toggle.setLabel('Reopen Tickets').setEmoji('🔓').setStyle(ButtonStyle.Success);
  else toggle.setLabel('Close Tickets For The Day').setEmoji('🔒').setStyle(ButtonStyle.Danger);
  const picker = new StringSelectMenuBuilder()
    .setCustomId('ticketmenu:days')
    .setPlaceholder('Pick days to close tickets')
    .setMinValues(0)
    .setMaxValues(days.length)
    .addOptions(days.map((d) => ({ label: d.label, value: d.key, default: db.closedDays.includes(d.key) })));
  return { embeds: [e], components: [new ActionRowBuilder().addComponents(toggle), new ActionRowBuilder().addComponents(picker)] };
}
function setClosedDays(keys) {
  const today = dayKey(Date.now());
  db.closedDays = [...new Set(keys)].filter((k) => k >= today).sort(); // past days drop off
  save();
}

function ratingText(list) {
  const r = list.filter((h) => h.rating).map((h) => h.rating);
  return r.length ? `${(r.reduce((a, b) => a + b, 0) / r.length).toFixed(1)} ⭐ (${r.length})` : 'No ratings';
}
// staff activity for promotions: tickets claimed/closed + moderation cases + ratings
function activityEmbed(guild, days) {
  const since = Date.now() - days * 86400000;
  const hist = db.history.filter((h) => h.closedAt >= since);
  const cases = moderation.cases().filter((c) => c.at >= since && c.modId && c.modId !== guild.client.user.id);
  const s = {};
  const row = (id) => (s[id] ??= { claimed: 0, closed: 0, cases: 0, ratings: [] });
  for (const h of hist) {
    if (h.claimedBy) { row(h.claimedBy).claimed++; if (h.rating) row(h.claimedBy).ratings.push(h.rating); }
    if (h.closedBy && h.closedBy !== h.userId) row(h.closedBy).closed++;
  }
  for (const c of cases) if (c.type !== 'note') row(c.modId).cases++;
  const list = Object.entries(s).map(([id, v]) => ({ id, ...v, score: v.claimed * 2 + v.closed + v.cases }))
    .sort((a, b) => b.score - a.score).slice(0, 20);
  return new EmbedBuilder()
    .setTitle(`Staff Activity • last ${days} day${days === 1 ? '' : 's'}`)
    .setColor(config.brandColor)
    .setDescription((list.length ? list.map((v, i) => {
      const avg = v.ratings.length ? ` • ${(v.ratings.reduce((a, b) => a + b, 0) / v.ratings.length).toFixed(1)}⭐` : '';
      return `**${i + 1}.** <@${v.id}> • **${v.score}** pts\n-# ${v.claimed} tickets claimed • ${v.closed} closed • ${v.cases} mod actions${avg}`;
    }).join('\n') : 'No staff activity in this period.')
      + '\n\n-# Points: claimed ticket = 2, closed ticket = 1, moderation action = 1')
    .setFooter({ text: `${NAME} • Use this to help decide promotions` })
    .setTimestamp();
}
function statsEmbed(guild, member, days) {
  const since = Date.now() - days * 86400000;
  const recent = db.history.filter((h) => h.closedAt >= since);
  if (member) {
    const claimed = recent.filter((h) => h.claimedBy === member.id);
    const closed = recent.filter((h) => h.closedBy === member.id);
    const byPrio = {};
    for (const h of claimed) byPrio[h.priority || 'none'] = (byPrio[h.priority || 'none'] || 0) + 1;
    const replies = claimed.filter((h) => h.firstStaffReplyAt).map((h) => h.firstStaffReplyAt - h.openedAt);
    const avg = replies.length ? fmtDuration(replies.reduce((a, b) => a + b, 0) / replies.length) : '-';
    return new EmbedBuilder()
      .setTitle(`Ticket stats • ${member.displayName}`)
      .setColor(config.brandColor)
      .setDescription(`Last **${days}** days`)
      .addFields(
        { name: 'Claimed', value: String(claimed.length), inline: true },
        { name: 'Closed', value: String(closed.length), inline: true },
        { name: 'Avg first reply', value: avg, inline: true },
        { name: 'Rating', value: ratingText(claimed), inline: true },
        { name: 'Claimed by priority', value: ['urgent', 'high', 'medium', 'low', 'none'].map((k) => `${PRIORITIES[k].emoji} ${PRIORITIES[k].label}: ${byPrio[k] || 0}`).join('\n') },
      );
  }
  const score = {};
  for (const h of recent) {
    if (h.claimedBy) (score[h.claimedBy] ??= { c: 0, x: 0 }).c += 1;
    if (h.closedBy) (score[h.closedBy] ??= { c: 0, x: 0 }).x += 1;
  }
  const top = Object.entries(score).sort((a, b) => (b[1].c + b[1].x) - (a[1].c + a[1].x)).slice(0, 15);
  return new EmbedBuilder()
    .setTitle('Ticket leaderboard')
    .setColor(config.brandColor)
    .setDescription(`Last **${days}** days • ${recent.length} tickets closed • ${Object.keys(db.open).length} open now\n\n`
      + (top.length ? top.map(([id, s], i) => `**${i + 1}.** <@${id}> - ${s.c} claimed, ${s.x} closed`).join('\n') : 'No tickets yet.'));
}

// ---------------------------------------------------------------------------------------------
// CLIENT
// ---------------------------------------------------------------------------------------------
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildModeration], // members = joins / anti-raid, moderation = ban logs
  // renames are limited to 2 per 10 minutes: fail straight away instead of freezing the bot for minutes
  rest: { rejectOnRateLimit: (info) => info.method === 'PATCH' && info.route.startsWith('/channels') },
});

const moderation = require('./moderation')(client, config, DATA_DIR); // warns, mutes, kicks, bans, auto-mod, anti-raid, logs
client.on(Events.GuildMemberAdd, (m) => verify.onJoin(m, moderation.lockedDown()).catch((e) => console.warn('[verify] join', e.message)));
const giveaways = require('./giveaways')(client, config, DATA_DIR, moderation); // /giveaway + the 🎉 Enter button
const allCommands = () => [...commands, setup.command, channels.command, giveroles.command, ...moderation.commands, ...giveaways.commands];

// SECURITY: this bot works in ONE server, the first one it is added to (or SERVER_ID / config.json "guildId").
// Added anywhere else = it leaves straight away.
async function leaveIfNotOurs(g) {
  if (!config.guildId || g.id === config.guildId) return;
  console.warn(`[security] in another server (${g.name}) - leaving`);
  await g.leave().catch(() => {});
}
let started = false;
async function startIn(guild) {
  if (started) return;
  started = true;
  try {
    await guild.commands.set(allCommands());
    console.log(`[bot] running in ${guild.name}${config.ready ? '' : ' - now run /setup there (server owner only)'}`);
    // forget tickets whose channel was deleted while the bot was offline
    let removed = 0;
    for (const id of Object.keys(db.open)) {
      if (!(await guild.channels.fetch(id).catch(() => null))) { delete db.open[id]; removed++; }
    }
    if (removed) { save(); console.log(`[tickets] cleaned up ${removed} missing ticket(s)`); }
    // weekly staff activity report in the HR alerts channel
    if (!db.lastReport) { db.lastReport = Date.now(); save(); }
    setInterval(async () => {
      if (Date.now() - db.lastReport < 7 * 86400000) return;
      db.lastReport = Date.now();
      save();
      const chId = realIds([config.activityReportChannelId || config.priorityAlertChannelId])[0];
      if (!chId) return;
      const ch = await client.channels.fetch(chId).catch(() => null);
      if (ch) ch.send({ content: '📊 **Weekly staff activity report**', embeds: [activityEmbed(guild, 7)] }).catch(() => {});
    }, 60 * 60 * 1000);
    // and pick up ticket channels the saved list doesn't know about (e.g. it was reset by a restart)
    const all = await guild.channels.fetch();
    for (const ch of all.values()) {
      if (ch && ch.type === ChannelType.GuildText && !db.open[ch.id] && TOPIC_RE.test(ch.topic || '')) await recoverTicket(ch);
    }
  } catch (err) {
    console.error('[bot] start-up problem:', err.message);
  }
}
client.on(Events.GuildCreate, async (g) => {
  if (!config.guildId) setup.useServer(g);
  if (g.id === config.guildId) await startIn(g);
  else await leaveIfNotOurs(g);
});

client.once(Events.ClientReady, async (c) => {
  load();
  console.log(`[bot] logged in as ${c.user.tag}`);
  const servers = [...c.guilds.cache.values()];
  if (!config.guildId && servers.length > 1) {
    console.error('[bot] in more than one server and not told which is ours - add SERVER_ID (your server\'s ID) to the variables');
    return;
  }
  if (!config.guildId && servers.length === 1) setup.useServer(servers[0]);
  for (const g of servers) await leaveIfNotOurs(g);
  const ours = config.guildId && c.guilds.cache.get(config.guildId);
  if (ours) await startIn(ours);
  else console.log(`[bot] add me to your server with this link: ${setup.inviteLink(c.user.id)}`);
});

// ---------------------------------------------------------------------------------------------
// REMOVE SOMEONE / HR-ONLY TICKETS
// Staff see tickets through their ROLE, so removing a staff member = a "can't view" rule on them personally
// (a personal rule beats their role). /ticket hronly hides the ticket from every staff role except HR.
// ---------------------------------------------------------------------------------------------
async function removeFromTicket(channel, t, user) {
  if (user.id === t.userId) return 'You can\'t remove the ticket owner. Close the ticket instead.';
  if (client.user && user.id === client.user.id) return 'I can\'t remove myself.';
  await channel.permissionOverwrites.edit(user.id, { ViewChannel: false, SendMessages: false }, { reason: 'Removed from ticket' });
  if (t.claimedBy === user.id) { t.claimedBy = null; save(); await refreshTicketMessage(channel, t); }
  return null;
}
async function setHROnly(channel, t, on, by) {
  const guild = channel.guild;
  const type = typeById(t.typeId);
  const hr = realIds(config.hrRoleIds && config.hrRoleIds.length ? config.hrRoleIds : (config.priorityPings || {}).urgent).filter((r) => guild.roles.cache.has(r));
  if (!hr.length) return 'There\'s no Manager or Founder role set up. The server owner can add one with `/setup`.';
  const staffRoles = [...new Set([...staffRolesFor(type), ...realIds(config.staffRoleIds)])].filter((r) => guild.roles.cache.has(r) && !hr.includes(r));
  const view = { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true };
  if (on) {
    for (const r of staffRoles) await channel.permissionOverwrites.edit(r, { ViewChannel: false }, { reason: `HR only (${by.tag})` });
    for (const r of hr) await channel.permissionOverwrites.edit(r, view, { reason: `HR only (${by.tag})` });
  } else {
    const allowed = staffRolesFor(type);
    for (const r of staffRoles) {
      if (allowed.includes(r)) await channel.permissionOverwrites.edit(r, view, { reason: `HR only lifted (${by.tag})` });
      else await channel.permissionOverwrites.delete(r).catch(() => {});
    }
  }
  t.hrOnly = on;
  save();
  return null;
}
function hrOnlyEmbed(on, by) {
  return new EmbedBuilder().setColor(on ? 0xe74c3c : 0x2ecc71)
    .setTitle(on ? '🔒 Restricted to HR' : '🔓 Restriction Lifted')
    .setDescription(on
      ? `This ticket has been restricted to the **HR team** by <@${by.id}>. Other staff can no longer see it.`
      : `This ticket is visible to the normal staff team again (by <@${by.id}>).`)
    .setFooter({ text: `${NAME} Support` }).setTimestamp();
}

// ---------------------------------------------------------------------------------------------
// ? PREFIX for the ticket + HR commands (?stats, ?activity, ?blacklist, ?note, ?close, ?claim, ?priority ...)
// (the moderation ? commands live in moderation.js; ?help shows both)
// ---------------------------------------------------------------------------------------------
const PFX = (config.moderation && config.moderation.prefix) || '?';
const TICKET_HELP = [
  ['stats [user] [days]', 'Ticket stats (HR)', 'hr'],
  ['activity [days]', 'Staff activity for promotions (HR)', 'hr'],
  ['blacklist add <user> <reason>', 'Stop someone opening tickets', 'bl'],
  ['blacklist remove <user>', 'Let them open tickets again', 'bl'],
  ['blacklist list', 'Everyone who is blocked', 'bl'],
  ['claim', 'Claim / unclaim this ticket', 'staff'],
  ['priority <low|medium|high|urgent>', 'Set this ticket\'s priority', 'staff'],
  ['note <text>', 'Staff-only note on this ticket', 'staff'],
  ['notes', 'Get this ticket\'s notes in your DMs', 'staff'],
  ['add <user>', 'Add someone to this ticket', 'staff'],
  ['remove <user>', 'Remove someone from this ticket', 'staff'],
  ['close [reason]', 'Close this ticket', 'staff'],
  ['hronly', 'Hide this ticket from all staff except HR', 'hr'],
  ['unhronly', 'Let normal staff see this ticket again', 'hr'],
];
async function prefixUser(token) {
  const id = (/^<@!?(\d{15,25})>$/.exec(token || '') || [])[1] || (/^\d{15,25}$/.test(token || '') ? token : null);
  return id ? client.users.fetch(id).catch(() => null) : null;
}
async function ticketPrefix(m) {
  const body = m.content.slice(PFX.length).trim();
  if (!body) return false;
  const [raw, ...args] = body.split(/\s+/);
  const name = raw.toLowerCase();
  const member = m.member;
  const send = async (embed, deleteAfter) => {
    const r = await m.reply({ embeds: [embed], allowedMentions: { parse: [], repliedUser: false } }).catch(() => null);
    if (r && deleteAfter) setTimeout(() => { r.delete().catch(() => {}); m.delete().catch(() => {}); }, deleteAfter);
    return r;
  };
  const ok = (text) => send(new EmbedBuilder().setColor(0x2ecc71).setDescription(`✅ ${text}`));
  const no = (text) => send(new EmbedBuilder().setColor(0xe74c3c).setDescription(`❌ ${text}`), 12000);
  const usage = (problem, use, example) => send(new EmbedBuilder().setColor(0xe74c3c).setTitle('Incorrect Usage')
    .setDescription(`❌ ${problem}`).addFields({ name: 'Usage', value: `\`${PFX}${use}\`` }, { name: 'Example', value: `\`${PFX}${example}\`` })
    .setFooter({ text: '<> = required • [] = optional' }), 25000);

  if (['help', 'cmds', 'commands', 'modhelp'].includes(name)) {
    if (!isStaff(member)) return false;
    const e = moderation.helpEmbed(member);
    const allowed = TICKET_HELP.filter(([, , who]) => who === 'staff' || (who === 'hr' && isHR(member)) || (who === 'bl' && (isHR(member) || moderation.can(member, 'blacklist'))));
    if (allowed.length) e.addFields({ name: 'Tickets & HR', value: allowed.map(([u, a]) => `\`${PFX}${u}\`\n-# ${a}`).join('\n').slice(0, 1024) });
    await m.reply({ embeds: [e], allowedMentions: { repliedUser: false } });
    return true;
  }

  if (name === 'stats') {
    if (!isHR(member)) return isStaff(member) ? (await no('Only HR can view ticket stats.'), true) : false;
    let target = null;
    let days = 30;
    for (const a of args) {
      if (/^\d{1,3}$/.test(a)) days = Math.min(365, Math.max(1, Number(a)));
      else { const u = await prefixUser(a); if (!u) return (await usage(`I couldn't find \`${a.slice(0, 30)}\`.`, 'stats [user] [days]', 'stats @John 30'), true); target = await m.guild.members.fetch(u.id).catch(() => null); }
    }
    await send(statsEmbed(m.guild, target, days));
    return true;
  }
  if (name === 'activity') {
    if (!isHR(member)) return isStaff(member) ? (await no('Only HR can view staff activity.'), true) : false;
    const days = args[0] ? Number(args[0]) : 7;
    if (!Number.isInteger(days) || days < 1 || days > 90) return (await usage('Days must be a number from 1 to 90.', 'activity [days]', 'activity 14'), true);
    await send(activityEmbed(m.guild, days));
    return true;
  }
  if (name === 'blacklist' || name === 'bl') {
    if (!isHR(member) && !moderation.can(member, 'blacklist')) return isStaff(member) ? (await no('You don\'t have permission to manage the ticket blacklist.'), true) : false;
    const sub = (args[0] || '').toLowerCase();
    if (sub === 'list') {
      const rows = Object.entries(db.blacklist);
      await send(new EmbedBuilder().setTitle('Ticket Blacklist').setColor(config.brandColor)
        .setDescription(rows.length ? rows.slice(0, 40).map(([id, b]) => `<@${id}> • ${b.reason}\n-# by <@${b.by}> <t:${Math.floor(b.at / 1000)}:R>`).join('\n') : 'Nobody is blacklisted.'));
      return true;
    }
    if (sub !== 'add' && sub !== 'remove') return (await usage('Say **add**, **remove** or **list**.', 'blacklist add <user> <reason>', 'blacklist add @John Spamming tickets'), true);
    const u = await prefixUser(args[1]);
    if (!u) return (await usage(args[1] ? `I couldn't find \`${args[1].slice(0, 30)}\`.` : 'You need to say **who**.', `blacklist ${sub} <user>${sub === 'add' ? ' <reason>' : ''}`, sub === 'add' ? 'blacklist add @John Spamming tickets' : 'blacklist remove @John'), true);
    if (sub === 'add') {
      const reason = args.slice(2).join(' ').trim();
      if (!reason) return (await usage('You need to give a **reason**.', 'blacklist add <user> <reason>', 'blacklist add @John Spamming tickets'), true);
      db.blacklist[u.id] = { reason: reason.slice(0, 300), by: m.author.id, at: Date.now() };
      save();
      await ok(`**${u.tag}** can no longer open tickets.`);
    } else {
      if (!db.blacklist[u.id]) return (await no(`**${u.tag}** isn't blacklisted.`), true);
      delete db.blacklist[u.id];
      save();
      await ok(`**${u.tag}** can open tickets again.`);
    }
    return true;
  }

  // inside a ticket
  const TICKET_CMDS = ['claim', 'priority', 'prio', 'note', 'notes', 'add', 'remove', 'close', 'hronly', 'unhronly'];
  if (!TICKET_CMDS.includes(name)) return false;
  const t = db.open[m.channelId] || (await recoverTicket(m.channel));
  if (!t && name === 'note') return false; // outside a ticket, ?note is the moderation 'note on a member' command
  if (!t) return isStaff(member) ? (await no('That only works inside an open ticket.'), true) : false;
  const type = typeById(t.typeId);
  const staff = isStaff(member, type);
  if (!staff && !(name === 'close' && m.author.id === t.userId)) return false;
  const fake = { user: m.author, member };

  if (name === 'claim') {
    if (t.claimedBy && t.claimedBy !== m.author.id) return (await no(`Already claimed by <@${t.claimedBy}>.`), true);
    t.claimedBy = t.claimedBy ? null : m.author.id;
    save();
    await refreshTicketMessage(m.channel, t);
    await m.delete().catch(() => {});
    await m.channel.send({ content: t.claimedBy ? `🙋 <@${m.author.id}> claimed this ticket.` : `<@${m.author.id}> unclaimed this ticket.`, allowedMentions: { parse: [] } });
    return true;
  }
  if (name === 'priority' || name === 'prio') {
    const level = (args[0] || '').toLowerCase();
    if (!['low', 'medium', 'high', 'urgent'].includes(level)) return (await usage('Pick **low**, **medium**, **high** or **urgent**.', 'priority <low|medium|high|urgent>', 'priority urgent'), true);
    await m.delete().catch(() => {});
    await setPriority(fake, m.channel, t, level);
    return true;
  }
  if (name === 'note') {
    const text = args.join(' ').trim();
    await m.delete().catch(() => {}); // the player must never see it
    if (!text) return (await usage('You need to write the **note**.', 'note <text>', 'note Player was rude in VC earlier'), true);
    t.notes = t.notes || [];
    t.notes.push({ by: m.author.id, text: text.slice(0, 400), at: Date.now() });
    save();
    m.author.send({ embeds: [new EmbedBuilder().setColor(config.brandColor).setDescription(`🔒 Note saved on ticket **#${pad(t.number)}**:\n${text.slice(0, 400)}`)] }).catch(() => {});
    return true;
  }
  if (name === 'notes') {
    await m.delete().catch(() => {});
    const list = t.notes || [];
    const sent = await m.author.send({ embeds: [new EmbedBuilder().setTitle(`🔒 Staff notes • Ticket #${pad(t.number)}`).setColor(config.brandColor)
      .setDescription(list.length ? list.map((n) => `<@${n.by}> <t:${Math.floor(n.at / 1000)}:R>\n${n.text}`).join('\n\n') : 'No notes yet.')] }).catch(() => null);
    if (!sent) await no('I couldn\'t DM you the notes. Open your DMs or use `/ticket notes`.');
    return true;
  }
  if (name === 'add' || name === 'remove') {
    const u = await prefixUser(args[0]);
    if (!u) return (await usage(args[0] ? `I couldn't find \`${args[0].slice(0, 30)}\`.` : 'You need to say **who**.', `${name} <user>`, `${name} @John`), true);
    if (name === 'add') {
      await m.channel.permissionOverwrites.edit(u.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true });
      await ok(`<@${u.id}> has been added to this ticket.`);
    } else {
      const err = await removeFromTicket(m.channel, t, u);
      if (err) return (await no(err), true);
      await ok(`<@${u.id}> has been removed from this ticket. They can no longer see it.`);
    }
    return true;
  }
  if (name === 'hronly' || name === 'unhronly') {
    if (!isHR(member)) return (await no('Only HR can do that.'), true);
    const err = await setHROnly(m.channel, t, name === 'hronly', m.author);
    if (err) return (await no(err), true);
    await m.delete().catch(() => {});
    await m.channel.send({ embeds: [hrOnlyEmbed(name === 'hronly', m.author)], allowedMentions: { parse: [] } });
    return true;
  }
  if (name === 'close') {
    await closeTicket(m.channel, m.author, args.join(' ').trim().slice(0, 300) || null);
    return true;
  }
  return false;
}

// first reply from staff (for the "Avg first reply" stat)
client.on(Events.MessageCreate, async (m) => {
  if (m.author.bot || !m.guild || m.guild.id !== config.guildId || !config.ready) return;
  if (m.content.startsWith(PFX)) {
    const handled = await ticketPrefix(m).catch((e) => { console.warn('[tickets] prefix error:', e); return false; });
    if (handled) return;
  }
  moderation.onMessage(m).catch((e) => console.warn('[mod] auto-mod error:', e.message));
  const t = db.open[m.channelId];
  if (!t || t.firstStaffReplyAt || m.author.id === t.userId) return;
  if (isStaff(m.member, typeById(t.typeId))) { t.firstStaffReplyAt = Date.now(); save(); }
});

client.on(Events.InteractionCreate, async (interaction) => {
  // ticket rating buttons live in DMs
  if (interaction.isButton() && interaction.customId.startsWith('rate:')) {
    const [, num, stars] = interaction.customId.split(':');
    const h = db.history.find((x) => String(x.number) === num && x.userId === interaction.user.id);
    if (!h) return interaction.reply({ content: 'That ticket could not be found.' }).catch(() => {});
    if (h.rating) return interaction.reply({ content: 'You already rated this ticket. Thank you!' }).catch(() => {});
    h.rating = Math.min(5, Math.max(1, Number(stars)));
    save();
    return interaction.update({ embeds: [new EmbedBuilder().setColor(0x2ecc71).setTitle('Thank you for your feedback!')
      .setDescription(`You rated this ticket **${'⭐'.repeat(h.rating)}**.`)], components: [] }).catch(() => {});
  }
  if (!interaction.guild || interaction.guild.id !== config.guildId) return; // only our own server
  try {
    // ---- /setup (owner only). Nothing else works until it has been done once
    if (setup.handles(interaction)) return await setup.handle(interaction, panelMessage);
    if (!config.ready) {
      if (interaction.isRepliable()) await interaction.reply({ content: 'The bot isn\'t set up yet. The server owner has to run `/setup` first.', flags: EPHEMERAL });
      return;
    }
    // ---- /channels (owner only)
    if (channels.handles(interaction)) return await channels.handle(interaction);
    // ---- the Verify button
    if (verify.handles(interaction)) return await verify.handle(interaction, moderation.lockedDown());
    // ---- "Get your roles" panel
    if (giveroles.handles(interaction)) return await giveroles.handle(interaction);
    // ---- moderation commands
    if (interaction.isChatInputCommand() && moderation.handles(interaction.commandName)) {
      return await moderation.handle(interaction);
    }
    // ---- giveaways
    if (giveaways.handles(interaction)) return await giveaways.handle(interaction);
    // ---- panel select -> form
    if (interaction.isStringSelectMenu() && interaction.customId === 'ticket:open') {
      const type = typeById(interaction.values[0]);
      if (!type) return interaction.reply({ content: 'That ticket type no longer exists.', flags: EPHEMERAL });
      if (isClosedDay(Date.now())) {
        interaction.message.edit(panelMessage()).catch(() => {});
        return interaction.reply({ content: closedNotice(Date.now()), flags: EPHEMERAL });
      }
      const banned = db.blacklist[interaction.user.id];
      if (banned) {
        return interaction.reply({ content: `You are not able to open tickets.\n**Reason:** ${banned.reason}\nIf you think this is a mistake, contact a member of HR.`, flags: EPHEMERAL });
      }
      const mine = Object.values(db.open).filter((t) => t.userId === interaction.user.id);
      if (mine.length >= config.maxOpenPerUser) {
        return interaction.reply({ content: `You already have ${mine.length} open ticket(s): ${mine.map((t) => `<#${t.channelId}>`).join(', ')}. Please use those.`, flags: EPHEMERAL });
      }
      const modal = new ModalBuilder().setCustomId(`ticket:form:${type.id}`).setTitle(`${type.label}`.slice(0, 45));
      for (const q of (type.questions || []).slice(0, 5)) {
        const input = new TextInputBuilder()
          .setCustomId(q.id)
          .setLabel(q.label.slice(0, 45))
          .setStyle(q.style === 'paragraph' ? TextInputStyle.Paragraph : TextInputStyle.Short)
          .setRequired(q.required !== false)
          .setMaxLength(Math.min(q.max || 1000, 4000));
        if (q.placeholder) input.setPlaceholder(q.placeholder.slice(0, 100));
        modal.addComponents(new ActionRowBuilder().addComponents(input));
      }
      await interaction.showModal(modal);
      // reset the menu so the same type can be picked again
      interaction.message.edit(panelMessage()).catch(() => {});
      return;
    }

    // ---- form submitted -> ticket channel
    if (interaction.isModalSubmit() && interaction.customId.startsWith('ticket:form:')) {
      const type = typeById(interaction.customId.split(':')[2]);
      if (!type) return interaction.reply({ content: 'That ticket type no longer exists.', flags: EPHEMERAL });
      if (isClosedDay(Date.now())) return interaction.reply({ content: closedNotice(Date.now()), flags: EPHEMERAL }); // form was already open
      await interaction.deferReply({ flags: EPHEMERAL });
      const answers = (type.questions || []).slice(0, 5).map((q) => ({ label: q.label, value: interaction.fields.getTextInputValue(q.id) || '' }));
      const channel = await openTicket(interaction, type, answers);
      return interaction.editReply(`Your ticket is open: ${channel}`);
    }

    // ---- /panel
    if (interaction.isChatInputCommand() && interaction.commandName === 'panel') {
      await interaction.channel.send(panelMessage());
      return interaction.reply({ content: 'Ticket panel posted.', flags: EPHEMERAL });
    }

    // ---- /tickets (owner only): the menu + its button and day picker
    const isMenuPart = (interaction.isButton() || interaction.isStringSelectMenu()) && interaction.customId.startsWith('ticketmenu:');
    if (isMenuPart || (interaction.isChatInputCommand() && interaction.commandName === 'tickets')) {
      if (!isOwner(interaction.member)) return interaction.reply({ content: 'Only the server owner can use this.', flags: EPHEMERAL });
      if (!isMenuPart) return interaction.reply({ ...ticketMenu(), flags: EPHEMERAL });
      const today = dayKey(Date.now());
      if (interaction.customId === 'ticketmenu:close') setClosedDays([...db.closedDays, today]);
      if (interaction.customId === 'ticketmenu:reopen') setClosedDays(db.closedDays.filter((k) => k !== today));
      if (interaction.customId === 'ticketmenu:days') {
        const shown = upcomingDays(Date.now()).map((d) => d.key);
        setClosedDays([...db.closedDays.filter((k) => !shown.includes(k)), ...interaction.values]);
      }
      return interaction.update(ticketMenu());
    }

    // ---- /stats
    if (interaction.isChatInputCommand() && interaction.commandName === 'stats') {
      if (!isHR(interaction.member)) return interaction.reply({ content: 'Only HR can view ticket stats.', flags: EPHEMERAL });
      const member = interaction.options.getMember('member');
      const days = interaction.options.getInteger('days') || 30;
      return interaction.reply({ embeds: [statsEmbed(interaction.guild, member, days)], flags: EPHEMERAL });
    }

    // ---- /activity (HR)
    if (interaction.isChatInputCommand() && interaction.commandName === 'activity') {
      if (!isHR(interaction.member)) return interaction.reply({ content: 'Only HR can view staff activity.', flags: EPHEMERAL });
      return interaction.reply({ embeds: [activityEmbed(interaction.guild, interaction.options.getInteger('days') || 7)], flags: EPHEMERAL });
    }

    // ---- /blacklist (Mod+ via moderation.permissions.blacklist, or HR)
    if (interaction.isChatInputCommand() && interaction.commandName === 'blacklist') {
      if (!isHR(interaction.member) && !moderation.can(interaction.member, 'blacklist')) {
        return interaction.reply({ content: 'You don\'t have permission to manage the ticket blacklist.', flags: EPHEMERAL });
      }
      const sub = interaction.options.getSubcommand();
      if (sub === 'list') {
        const rows = Object.entries(db.blacklist);
        return interaction.reply({ embeds: [new EmbedBuilder().setTitle('Ticket Blacklist').setColor(config.brandColor)
          .setDescription(rows.length ? rows.slice(0, 40).map(([id, b]) => `<@${id}> • ${b.reason}\n-# by <@${b.by}> <t:${Math.floor(b.at / 1000)}:R>`).join('\n') : 'Nobody is blacklisted.')], flags: EPHEMERAL });
      }
      const user = interaction.options.getUser('user');
      if (sub === 'add') {
        db.blacklist[user.id] = { reason: interaction.options.getString('reason'), by: interaction.user.id, at: Date.now() };
        save();
        return interaction.reply({ embeds: [new EmbedBuilder().setColor(0xe74c3c).setDescription(`✅ **${user.tag}** can no longer open tickets.`)], flags: EPHEMERAL });
      }
      delete db.blacklist[user.id];
      save();
      return interaction.reply({ embeds: [new EmbedBuilder().setColor(0x2ecc71).setDescription(`✅ **${user.tag}** can open tickets again.`)], flags: EPHEMERAL });
    }

    // ---- Claim Priority (works in the ticket and in the alert channel)
    if (interaction.isButton() && interaction.customId.startsWith('prioclaim:')) {
      return claimPriority(interaction, interaction.customId.split(':')[1]);
    }

    // everything below happens inside a ticket
    let inTicket = interaction.channel && db.open[interaction.channelId];
    const isTicketButton = interaction.isButton() && interaction.customId.startsWith('ticket:');
    const isTicketCmd = interaction.isChatInputCommand() && interaction.commandName === 'ticket';
    if (!isTicketButton && !isTicketCmd) return;
    if (!inTicket && !(await recoverTicket(interaction.channel))) {
      return interaction.reply({ content: 'This only works inside an open ticket.', flags: EPHEMERAL });
    }
    const t = db.open[interaction.channelId];
    const type = typeById(t.typeId);
    const staff = isStaff(interaction.member, type);
    const action = isTicketCmd ? interaction.options.getSubcommand() : interaction.customId.split(':')[1];

    if (action === 'claim') {
      if (!staff) return interaction.reply({ content: 'Only staff can claim tickets.', flags: EPHEMERAL });
      if (t.claimedBy && t.claimedBy !== interaction.user.id) {
        return interaction.reply({ content: `Already claimed by <@${t.claimedBy}>.`, flags: EPHEMERAL, allowedMentions: { parse: [] } });
      }
      t.claimedBy = t.claimedBy ? null : interaction.user.id;
      save();
      await refreshTicketMessage(interaction.channel, t);
      return interaction.reply({ content: t.claimedBy ? `🙋 <@${interaction.user.id}> claimed this ticket.` : `<@${interaction.user.id}> unclaimed this ticket.`, allowedMentions: { parse: [] } });
    }

    // ---- Accept / Deny on request tickets (config "review"): staff only, once per ticket
    if (action === 'review') {
      const review = type && type.review;
      if (!review) return interaction.reply({ content: 'This ticket has nothing to accept or deny.', flags: EPHEMERAL });
      if (!staff) return interaction.reply({ content: 'Only staff can accept or deny requests.', flags: EPHEMERAL });
      if (t.reviewed) {
        return interaction.reply({ content: `Already ${t.reviewed.result} by <@${t.reviewed.by}>.`, flags: EPHEMERAL, allowedMentions: { parse: [] } });
      }
      const accept = interaction.customId.split(':')[2] === 'accept';
      if (accept) {
        const roleId = realIds([review.roleId])[0];
        const member = await interaction.guild.members.fetch(t.userId).catch(() => null);
        if (!member) return interaction.reply({ content: 'They are not in the server anymore, so they can\'t get the role.', flags: EPHEMERAL });
        try {
          if (roleId) await member.roles.add(roleId, `Request accepted by ${interaction.user.tag} (ticket #${pad(t.number)})`);
        } catch (err) {
          console.warn('[tickets] review role failed:', err.message);
          return interaction.reply({ content: 'I couldn\'t give the role. My bot role needs **Manage Roles** and has to be **above** that role in Server Settings > Roles.', flags: EPHEMERAL });
        }
      }
      t.reviewed = { result: accept ? 'accepted' : 'denied', by: interaction.user.id, at: Date.now() };
      save();
      await refreshTicketMessage(interaction.channel, t);
      const e = new EmbedBuilder()
        .setColor(accept ? 0x2ecc71 : 0xe74c3c)
        .setTitle(accept ? '✅ Request Accepted' : '❌ Request Denied')
        .setDescription(`${accept ? (review.acceptText || 'Your request was accepted!') : (review.denyText || 'Your request was denied.')}\n\n${accept ? 'Accepted' : 'Denied'} by <@${interaction.user.id}>`)
        .setTimestamp();
      return interaction.reply({ content: `<@${t.userId}>`, embeds: [e], allowedMentions: { users: [t.userId] } });
    }

    if (action === 'prio' || action === 'priority') {
      if (!staff) return interaction.reply({ content: 'Only staff can set the priority.', flags: EPHEMERAL });
      const level = isTicketCmd ? interaction.options.getString('level') : interaction.customId.split(':')[2];
      if (!PRIORITIES[level] || level === 'none') return interaction.reply({ content: 'Unknown priority.', flags: EPHEMERAL });
      if (isTicketCmd) await interaction.deferReply({ flags: EPHEMERAL });
      else await interaction.deferUpdate(); // the button: no extra pop-up, the ticket message says it all
      await setPriority(interaction, interaction.channel, t, level);
      if (isTicketCmd) return interaction.editReply(`Priority set to ${PRIORITIES[level].emoji} ${PRIORITIES[level].label}.`);
      return;
    }

    if (action === 'close') {
      if (!staff && interaction.user.id !== t.userId) return interaction.reply({ content: 'Only staff or the ticket owner can close this.', flags: EPHEMERAL });
      if (isTicketCmd) {
        await interaction.reply({ content: 'Closing...', flags: EPHEMERAL });
        return closeTicket(interaction.channel, interaction.user, interaction.options.getString('reason'));
      }
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('ticket:closeyes').setLabel('Yes, close it').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId('ticket:closeno').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
      );
      return interaction.reply({ content: 'Are you sure you want to close this ticket?', components: [row], flags: EPHEMERAL });
    }
    if (action === 'closeyes') {
      if (!staff && interaction.user.id !== t.userId) return interaction.reply({ content: 'Not allowed.', flags: EPHEMERAL });
      await interaction.update({ content: 'Closing...', components: [] });
      return closeTicket(interaction.channel, interaction.user, null);
    }
    if (action === 'closeno') return interaction.update({ content: 'Cancelled.', components: [] });

    if (action === 'hronly' || action === 'unhronly') {
      if (!isHR(interaction.member)) return interaction.reply({ content: 'Only HR can do that.', flags: EPHEMERAL });
      await interaction.deferReply({ flags: EPHEMERAL });
      const err = await setHROnly(interaction.channel, t, action === 'hronly', interaction.user);
      if (err) return interaction.editReply(err);
      await interaction.channel.send({ embeds: [hrOnlyEmbed(action === 'hronly', interaction.user)], allowedMentions: { parse: [] } });
      return interaction.editReply('Done.');
    }
    if (action === 'note') {
      if (!staff) return interaction.reply({ content: 'Only staff can add notes.', flags: EPHEMERAL });
      t.notes = t.notes || [];
      t.notes.push({ by: interaction.user.id, text: interaction.options.getString('text'), at: Date.now() });
      save();
      return interaction.reply({ content: '🔒 Note saved. Only staff can see it (in `/ticket notes` and the ticket log).', flags: EPHEMERAL });
    }
    if (action === 'notes') {
      if (!staff) return interaction.reply({ content: 'Only staff can see notes.', flags: EPHEMERAL });
      const list = t.notes || [];
      return interaction.reply({ embeds: [new EmbedBuilder().setTitle(`🔒 Staff notes • Ticket #${pad(t.number)}`).setColor(config.brandColor)
        .setDescription(list.length ? list.map((n) => `<@${n.by}> <t:${Math.floor(n.at / 1000)}:R>\n${n.text}`).join('\n\n') : 'No notes yet. Add one with `/ticket note`.')], flags: EPHEMERAL });
    }
    if (action === 'add' || action === 'remove') {
      if (!staff) return interaction.reply({ content: 'Only staff can do that.', flags: EPHEMERAL });
      const user = interaction.options.getUser('user');
      if (action === 'add') {
        await interaction.channel.permissionOverwrites.edit(user.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true });
        return interaction.reply({ content: `Added <@${user.id}> to the ticket.`, allowedMentions: { users: [user.id] } });
      }
      const err = await removeFromTicket(interaction.channel, t, user);
      if (err) return interaction.reply({ content: err, flags: EPHEMERAL });
      return interaction.reply({ content: `Removed <@${user.id}> from the ticket. They can no longer see it.`, allowedMentions: { parse: [] } });
    }
  } catch (err) {
    console.error('[tickets] interaction error:', err);
    const msg = { content: 'Something went wrong. Check that the bot has the Manage Channels permission.', flags: EPHEMERAL };
    if (interaction.deferred || interaction.replied) interaction.editReply(msg).catch(() => {});
    else interaction.reply(msg).catch(() => {});
  }
});

if (!process.env.DISCORD_TOKEN) {
  console.error('[tickets] no DISCORD_TOKEN - put it in the .env file (see .env.example) or your host\'s variables');
  process.exit(1);
}
startWebServer();
client.login(process.env.DISCORD_TOKEN).catch((err) => {
  const text = String(err && err.message);
  if (/disallowed intents/i.test(text)) console.error('[bot] turn ON "Server Members Intent" and "Message Content Intent" (Discord Developer Portal > your bot > Bot page), then restart');
  else if (/invalid token/i.test(text)) console.error('[bot] DISCORD_TOKEN is wrong - press Reset Token on the Bot page and paste the new one');
  else console.error('[bot] could not log in:', text);
  process.exit(1);
});
