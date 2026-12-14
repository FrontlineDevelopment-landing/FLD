// /channels (server owner only): the server's channel layout.
//   /channels build   shows LAYOUT below and every old channel it would delete. Nothing happens until you press the red button.
// The new channels are made first. The old ones are only deleted once everything new is in place, and only the ones on that list.
// A channel you already have is reused (with its messages) when the same people could see it.
const {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ChannelSelectMenuBuilder, MessageFlags,
} = require('discord.js');

const EPHEMERAL = MessageFlags.Ephemeral;
const P = PermissionFlagsBits;
const T = ChannelType;

// type: text, news (people can follow it), forum (one post per topic), voice. News + forum need a Community server, else = text.
// who:  open = everyone reads, even before they verify (verify.js), Admin and up post
//       read = verified people read, Admin and up post    chat = verified people talk
//       staff = staff only    staffread = staff read, Admin and up post
// setup: one of the channels /setup takes care of (only moved + put in order here, and renamed if it says rename: true)
// also: other names it may already have. Emojis don't count when names are compared.
const LAYOUT = [
  { name: '🏠 Welcome', who: 'open', also: ['starthere', 'landingarea'], channels: [
    { name: '👋-welcome', type: 'text', who: 'open', also: ['welcomes', 'arrivals', 'lobby'] },
    { name: '📜-rules', type: 'text', who: 'open', also: ['rulesandinfo', 'serverrules', 'rulesinfo'] },
    { name: '✅-verify', type: 'text', who: 'open', also: ['verification', 'verifyhere', 'getverified'], panel: true },
  ] },
  { name: '📌 Information', also: ['informationalchannels', 'info'], channels: [
    { name: '📢-announcements', type: 'news', who: 'read', also: ['announcement', 'news'] },
    { name: '🤔-faq', type: 'text', who: 'read', also: ['frequentlyaskedquestions'], topic: 'Read this before you ask' },
    { name: '🔔-get-roles', type: 'text', who: 'read', also: ['reactionroles', 'selfroles', 'roles', 'pingroles'], topic: 'Pick what you get pinged for' },
    { name: '🎬-content-creators', type: 'text', who: 'read', also: ['content', 'creators'], topic: 'Videos and streams of the game' },
  ] },
  { name: '🔨 Development', also: ['thegame', 'game', 'dev'], channels: [
    { name: '👷-dev-blog', type: 'news', who: 'read', also: ['developmentblog', 'development', 'gamedevelopment', 'sneakpeeks', 'sneakpeek', 'futureupdates', 'teasers'], topic: 'What we\'re working on' },
    { name: '🚙-vehicle-previews', type: 'news', who: 'read', also: ['vehicledevelopment', 'cardevelopment', 'vehicledev', 'cardev'], topic: 'New vehicles before they come out' },
    { name: '📦-update-log', type: 'news', who: 'read', also: ['changelogs', 'changelog', 'gameupdates', 'updates', 'updatelogs'], topic: 'What changed in each update' },
  ] },
  { name: '🌲 Community', also: ['chat', 'communitychannels', 'generalchannels'], channels: [
    { name: '💬-general', type: 'text', who: 'chat', also: ['chat', 'generalchat', 'mainchat', 'primary'] },
    { name: '📸-media', type: 'text', who: 'chat', also: ['pictures', 'images', 'photos'], topic: 'Screenshots and clips' },
    { name: '🏁-car-showcase', type: 'forum', who: 'chat', also: ['specshowcase', 'showcase'], topic: 'Show off your car. One post per car.' },
    { name: '⚡-bot-commands', type: 'text', who: 'chat', also: ['botcmds', 'commands', 'botcommand'] },
  ] },
  { name: '💡 Suggestions', also: ['feedback'], channels: [
    { name: '🛻-car-suggestions', type: 'forum', who: 'chat', also: ['vehiclesuggestions'], topic: 'One car per post. Search first so it isn\'t posted twice.' },
    { name: '✨-game-suggestions', type: 'forum', who: 'chat', also: ['featuresuggestions', 'suggestions', 'gameideas'], topic: 'One idea per post. Search first so it isn\'t posted twice.' },
  ] },
  { name: '🎫 Help & Support', also: ['support', 'help'], channels: [
    { name: '📩-support-tickets', setup: 'support', rename: true },
    { name: '🤝-help-chat', type: 'text', who: 'chat', also: ['help', 'questions', 'support'], topic: 'Quick questions. For anything private, open a ticket.' },
    { name: '🎮-game-reports', type: 'forum', who: 'chat', also: ['gamereport', 'playerreports', 'playerreport', 'reports', 'ingamereports'], topic: 'Report someone breaking the rules in the game. One post per report: their Roblox username, what they did, and a video or screenshot. Reporting staff? Open a ticket instead.' },
    { name: '🚩-discord-reports', type: 'forum', who: 'chat', also: ['discordreport', 'serverreports'], topic: 'Report someone breaking the rules in this Discord. One post per report: who it is, what they did, and a screenshot. Reporting staff? Open a ticket instead.' },
    { name: '🐛-bug-reports', type: 'forum', who: 'chat', also: ['bugs', 'gamebugs', 'bugreport'], topic: 'One bug per post. Say what happened and how to make it happen.' },
  ] },
  { name: '🔊 Voice', also: ['voicechannels', 'voicechat'], channels: [
    { name: '🎧 Voice 1', type: 'voice', who: 'chat', limit: 25, also: ['voicechatroom1', 'lounge1', 'generalvoice', 'general'] },
    { name: '🎧 Voice 2', type: 'voice', who: 'chat', limit: 25, also: ['voicechatroom2', 'lounge2'] },
    { name: '🎧 Voice 3', type: 'voice', who: 'chat', limit: 25, also: ['voicechatroom3'] },
  ] },
  { name: '💼 Staff', who: 'staff', also: ['staffonly', 'staffchannels'], channels: [
    { name: '📣-staff-announcements', type: 'text', who: 'staffread', also: ['staffnews'] },
    { name: '☕-staff-chat', type: 'text', who: 'staff', also: ['staffgeneral'] },
    { name: '🔒 Staff Voice', type: 'voice', who: 'staff', also: ['staffvc'] },
  ] },
  { name: '📂 Tickets', setup: 'ticketCategory', rename: true, channels: [] },
  { name: '🗒️ Staff Logs', who: 'none', also: ['logs'], channels: [
    { name: 'hr-alerts', setup: 'alerts' },
    { name: 'ticket-logs', setup: 'ticketLogs' },
    { name: 'mod-logs', setup: 'modLogs' },
    { name: 'server-logs', setup: 'serverLogs' },
  ] },
];
const PER_DELETE = 100; // what fits in one list: nothing is ever deleted that you weren't shown
const TYPES = { text: T.GuildText, news: T.GuildAnnouncement, forum: T.GuildForum, voice: T.GuildVoice };
const ICON = { text: '#', news: '📢', forum: '🗂️', voice: '🔊' };

const plain = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const sameName = (def, name) => [plain(def.name), ...(def.also || [])].includes(plain(name));
// an emoji can come back from Discord without its invisible "show as emoji" mark: that's still the same name
const look = (s) => String(s).replace(/\uFE0F/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// channel edits fail straight away when Discord says "slow down" (see index.js): here it's fine to wait for it
async function patiently(fn) {
  for (let tries = 0; ; tries++) {
    try { return await fn(); } catch (e) {
      const wait = /^RateLimitError/.test(String(e && e.name)) ? Number(e.retryAfter) || 1000 : null;
      if (wait === null || wait > 60000 || tries >= 4) throw e;
      await sleep(wait + 250);
    }
  }
}

module.exports = function setupChannels(config, setup, verify) {
  const command = new SlashCommandBuilder().setName('channels').setDescription('Owner only: build the channel layout and delete the old channels')
    .setDefaultMemberPermissions(P.Administrator).setDMPermission(false)
    .addSubcommand((s) => s.setName('build').setDescription('Make the new channels and delete the old ones (shows you the whole list first)'));

  const layoutIds = () => (setup.saved().layout ??= {}); // "name" -> channel ID, so running it again never doubles anything
  const staffRoles = () => config.staffRoleIds || [];

  // ---------------------------------------------------------------------------------------------
  // WHO CAN SEE WHAT
  // ---------------------------------------------------------------------------------------------
  function overwrites(guild, who) {
    const me = guild.members.me;
    const bits = (list) => list.filter((b) => me.permissions.has(b)); // Discord refuses rules about things the bot can't do itself
    const see = [P.ViewChannel, P.ReadMessageHistory];
    const talk = [...see, P.SendMessages, P.EmbedLinks, P.AttachFiles];
    const post = [P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads, P.CreatePrivateThreads];
    const bot = { id: me.id, allow: bits(talk) };
    const upper = setup.from('admin');
    const lower = staffRoles().filter((id) => !upper.includes(id));
    const hidden = { id: guild.id, deny: [P.ViewChannel] };
    if (who === 'open') return [{ id: guild.id, allow: see, deny: bits(post) }, bot, ...upper.map((id) => ({ id, allow: bits(talk) }))];
    const verified = verify.findRole(guild);
    const gate = [{ id: guild.id, deny: [P.ViewChannel, ...(who === 'read' ? bits(post) : [])] }, bot, { id: verified && verified.id, allow: see }];
    if (who === 'chat') return [...gate, ...staffRoles().map((id) => ({ id, allow: see }))]; // talking comes from what @everyone can do, so /lockdown works
    if (who === 'read') return [...gate, ...lower.map((id) => ({ id, allow: see })), ...upper.map((id) => ({ id, allow: bits(talk) }))];
    if (who === 'staff') return [hidden, bot, ...staffRoles().map((id) => ({ id, allow: bits([...talk, P.Connect, P.Speak]) }))];
    if (who === 'staffread') return [hidden, bot, ...lower.map((id) => ({ id, allow: see, deny: [P.SendMessages] })), ...upper.map((id) => ({ id, allow: bits(talk) }))];
    return [hidden, bot]; // none: only the owner and Administrators
  }
  // a channel is only reused if everyone who is going to see it could see it already (its old messages stay readable)
  function sameCrowd(guild, ch, who) {
    const crowd = who === 'open' ? [guild.id] : who === 'chat' || who === 'read' ? [(verify.findRole(guild) || guild).id] : staffRoles();
    return crowd.every((id) => { const r = guild.roles.cache.get(id); return !r || ch.permissionsFor(r).has(P.ViewChannel); });
  }

  // ---------------------------------------------------------------------------------------------
  // PLAN
  // ---------------------------------------------------------------------------------------------
  function makePlan(guild, keep = []) {
    const saved = setup.saved();
    const all = guild.channels.cache.filter((c) => !c.isThread());
    const used = new Set(Object.values(saved.channels).filter(Boolean));
    const ids = layoutIds();
    const rows = [];
    const missing = [];
    const remembered = (def, type) => {
      const fits = (c) => c && !used.has(c.id) && (type === T.GuildText ? ![T.GuildCategory, T.GuildVoice].includes(c.type) : c.type === type);
      const key = [def.name, ...Object.keys(ids)].find((k, n) => (n === 0 || sameName(def, k)) && fits(all.get(ids[k])));
      return key ? all.get(ids[key]) : null;
    };
    const kept = (c) => keep.includes(c.id) || keep.includes(c.parentId);
    // a channel you made yourself inside one of these categories is yours: it's never touched
    const built = new Set();
    const notYours = new Set([...Object.values(ids), ...(saved.oldChannels || [])]);
    const yours = (c) => built.has(c.parentId) && !notYours.has(c.id);
    const usable = (c) => !used.has(c.id) && !kept(c) && !yours(c) && c.manageable;
    for (const cat of LAYOUT) {
      const row = { def: cat, id: null, channels: [] };
      if (cat.setup) row.id = saved.channels[cat.setup];
      else {
        const was = remembered(cat, T.GuildCategory);
        if (was) built.add(was.id);
        const found = was || all.find((c) => c.type === T.GuildCategory && usable(c) && sameName(cat, c.name)) || null;
        if (found) { row.id = found.id; used.add(found.id); }
      }
      if (cat.setup && !all.has(row.id)) missing.push(cat.name);
      rows.push(row);
    }
    // exact names first, so "chat" isn't taken as general when there's a real #general
    const defs = rows.flatMap((row) => row.channels = row.def.channels.map((def) => ({ def, id: null })));
    for (const x of defs) {
      if (x.def.setup) { x.id = saved.channels[x.def.setup]; if (!all.has(x.id)) missing.push(x.def.name); }
      else {
        const was = remembered(x.def, x.def.type === 'voice' ? T.GuildVoice : T.GuildText);
        if (was) { x.id = was.id; used.add(was.id); }
      }
    }
    const rulesId = guild.rulesChannelId;
    for (const pass of ['rules', 'exact', 'other']) {
      for (const x of defs) {
        if (x.id || x.def.setup) continue;
        const voice = x.def.type === 'voice';
        const fits = (c) => (voice ? c.type === T.GuildVoice : [T.GuildText, T.GuildAnnouncement, T.GuildForum].includes(c.type))
          && usable(c) && c.id !== guild.publicUpdatesChannelId && sameCrowd(guild, c, x.def.who);
        const c = pass === 'rules' ? (plain(x.def.name) === 'rules' && all.get(rulesId) && fits(all.get(rulesId)) ? all.get(rulesId) : null)
          : all.find((ch) => fits(ch) && ch.id !== rulesId && (pass === 'exact' ? plain(ch.name) === plain(x.def.name) : sameName(x.def, ch.name)));
        if (c) { x.id = c.id; used.add(c.id); }
      }
    }
    // everything that's left over
    const old = [];
    const stuck = [];
    const stay = [];
    for (const c of all.sort((a, b) => a.rawPosition - b.rawPosition).values()) {
      if (c.type === T.GuildCategory || used.has(c.id)) continue;
      if (c.parentId && c.parentId === saved.channels.ticketCategory) continue; // open tickets
      if (kept(c) || yours(c)) stay.push(c.id);
      else if (c.id === rulesId || c.id === guild.publicUpdatesChannelId) stay.push(c.id); // Discord doesn't let a Community server lose these
      else if (!c.manageable) stuck.push(c.id);
      else old.push(c.id);
    }
    const going = new Set(old.slice(0, PER_DELETE));
    // categories that will be empty afterwards
    const cats = all.filter((c) => c.type === T.GuildCategory && !used.has(c.id) && !kept(c) && c.manageable
      && all.filter((k) => k.parentId === c.id).every((k) => going.has(k.id) || used.has(k.id))).map((c) => c.id).slice(0, 25);
    return { rows, old: [...going], allOld: old, more: old.length - going.size, cats, stay, stuck, missing };
  }

  // as many as fit, then "+12 more"
  function mentions(ids, max) {
    let text = '';
    for (let n = 0; n < ids.length; n++) {
      const next = `${text ? ' ' : ''}<#${ids[n]}>`;
      if (text.length + next.length > max - 12) return `${text} +${ids.length - n} more`;
      text += next;
    }
    return text;
  }
  function planMessage(guild, plan, keep) {
    const community = guild.features.includes('COMMUNITY');
    const e = new EmbedBuilder().setColor(config.brandColor).setTitle(`${config.serverName} channels`)
      .setDescription('✅ = you already have it, I\'ll tidy it up and keep its messages\n➕ = I\'ll make it\n\n🔒 People only see the Welcome category and the ticket channel until they press **Verify**. Everyone who is already here has to press it once too (staff and bots don\'t).')
      .addFields(plan.rows.map((row) => ({
        name: row.def.name,
        value: row.channels.map((x) => (x.id ? `✅ <#${x.id}>` : `➕ ${ICON[x.def.type]} ${x.def.name}`)).join('\n') || 'Open tickets go here',
        inline: true,
      })));
    if (plan.stay.length) e.addFields({ name: 'Staying how they are', value: mentions(plan.stay, 500) });
    if (plan.stuck.length) e.addFields({ name: '⚠️ I can\'t touch these', value: `${mentions(plan.stuck, 400)}\nGive my role access to them, or sort them yourself.` });
    if (!community) e.setFooter({ text: 'Your server isn\'t a Community server, so announcements and forums will be normal text channels.' });
    const embeds = [e];
    const n = plan.old.length;
    const many = `${n} old channel${n === 1 ? '' : 's'}`;
    if (n || plan.cats.length) {
      const d = new EmbedBuilder().setColor(0xe74c3c).setTitle(n ? `🗑️ Deleting ${many}` : '🗑️ Deleting the empty categories')
        .setDescription(mentions(plan.old, 4000) || 'No channels, just the categories below.')
        .setFooter({ text: 'Their messages go too, and nobody can bring them back. Want to keep one? Pick it in the menu below first.' });
      if (plan.cats.length) d.addFields({ name: 'Empty categories', value: mentions(plan.cats, 1000) });
      if (plan.more) d.addFields({ name: 'Too many for one go', value: `${plan.more} more will be left. Run this again for those.` });
      embeds.push(d);
    }
    const menu = new ChannelSelectMenuBuilder().setCustomId('channels:keep').setPlaceholder('Old channels to keep (optional)')
      .setMinValues(0).setMaxValues(25).setDefaultChannels(keep.slice(0, 25));
    return {
      embeds,
      components: [
        new ActionRowBuilder().addComponents(menu),
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('channels:go').setLabel(n ? `Build it and delete ${many}` : 'Build it').setStyle(n ? ButtonStyle.Danger : ButtonStyle.Success),
          new ButtonBuilder().setCustomId('channels:cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
        ),
      ],
    };
  }

  // ---------------------------------------------------------------------------------------------
  // BUILD
  // ---------------------------------------------------------------------------------------------
  async function build(guild, plan) {
    const ids = layoutIds();
    setup.saved().oldChannels = plan.allOld; // still known as old if this stops halfway
    const community = guild.features.includes('COMMUNITY');
    const reason = 'Bot /channels build';
    const order = [];
    const notes = [];
    const unnamed = [];
    // Discord only allows 2 renames per channel every 10 minutes, so those go on their own and never stop the build
    async function rename(ch, name) {
      if (look(ch.name) === look(name)) return;
      try { await patiently(() => ch.edit({ name, reason })); } catch (e) { console.warn('[channels] rename', ch.name, e.message); unnamed.push(ch.id); }
    }
    let made = 0;
    let reused = 0;
    async function create(options) {
      made += 1;
      const special = options.type === T.GuildAnnouncement || options.type === T.GuildForum;
      if (special && !community) options = { ...options, type: T.GuildText };
      try { return await guild.channels.create({ ...options, reason }); } catch (e) {
        if (!special || options.type === T.GuildText || e.status === 403) throw e;
        return guild.channels.create({ ...options, type: T.GuildText, reason }); // this server can't have that type
      }
    }
    await verify.ensureRole(guild);
    await verify.letBotsIn(guild);
    for (const row of plan.rows) {
      let cat = guild.channels.cache.get(row.id);
      if (row.def.setup) {
        if (!cat) throw new Error('The Tickets category is gone. Run /setup again first.');
        if (row.def.rename) await rename(cat, row.def.name);
      } else if (cat) {
        await patiently(() => cat.edit({ permissionOverwrites: overwrites(guild, row.def.who || 'chat'), reason }));
        await rename(cat, row.def.name);
      } else {
        cat = await create({ name: row.def.name, type: T.GuildCategory, permissionOverwrites: overwrites(guild, row.def.who || 'chat') });
        made -= 1; // the count you see is channels, not categories
      }
      if (!row.def.setup) { ids[row.def.name] = cat.id; setup.save(); }
      order.push(cat.id);
      const inside = [];
      for (const x of row.channels) {
        let ch = guild.channels.cache.get(x.id);
        if (x.def.setup) {
          if (!ch) throw new Error(`#${x.def.name} is gone. Run /setup again first.`);
          if (ch.parentId !== cat.id) await patiently(() => ch.edit({ parent: cat.id, reason }));
          if (x.def.rename) await rename(ch, x.def.name);
        } else if (ch) {
          reused += 1;
          await patiently(() => ch.edit({ parent: cat.id, permissionOverwrites: overwrites(guild, x.def.who), reason }));
          await rename(ch, x.def.name);
          if (x.def.type === 'news' && community && ch.type === T.GuildText) { // a normal one becomes an announcement channel
            await patiently(() => ch.edit({ type: T.GuildAnnouncement, reason })).catch((e) => console.warn('[channels] type', ch.name, e.message));
          }
        } else {
          ch = await create({ name: x.def.name, type: TYPES[x.def.type], parent: cat.id, topic: x.def.type === 'voice' ? undefined : x.def.topic,
            userLimit: x.def.limit, permissionOverwrites: overwrites(guild, x.def.who) });
        }
        if (!x.def.setup) { ids[x.def.name] = ch.id; setup.save(); }
        inside.push(ch.id);
        if (x.def.panel) await verify.post(ch); // before anything gets locked, so nobody is ever stuck outside
      }
      const others = row.def.setup ? [] : cat.children.cache.filter((c) => !inside.includes(c.id) && !plan.old.includes(c.id)).sort((a, b) => a.rawPosition - b.rawPosition).map((c) => c.id);
      row.placed = [...inside, ...others];
    }

    if (unnamed.length) notes.push(`I couldn't rename ${mentions(unnamed, 400)} yet. Wait 10 minutes and run this again.`);
    if (plan.stuck.length) notes.push(`I have no access to ${mentions(plan.stuck, 400)}.`);

    // top to bottom: the layout, then whatever you kept
    const rest = guild.channels.cache.filter((c) => c.type === T.GuildCategory && !order.includes(c.id))
      .sort((a, b) => a.rawPosition - b.rawPosition).map((c) => c.id);
    const positions = [...order, ...rest].map((channel, position) => ({ channel, position }));
    for (const row of plan.rows) row.placed.forEach((channel, position) => positions.push({ channel, position }));
    await guild.channels.setPositions(positions).catch((e) => { console.warn('[channels] order:', e.message); notes.push('I couldn\'t put them all in order. Drag any that are in the wrong spot.'); });

    return { made, reused, notes };
  }

  // ---------------------------------------------------------------------------------------------
  // DELETE THE OLD ONES
  // ---------------------------------------------------------------------------------------------
  async function remove(guild, ids, onlyEmpty) {
    const failed = [];
    let gone = 0;
    for (const id of ids) {
      const ch = guild.channels.cache.get(id);
      if (!ch || (onlyEmpty && ch.children.cache.size)) continue;
      try { await ch.delete('Bot /channels build'); gone += 1; } catch (e) { console.warn('[channels] could not delete', ch.name, e.message); failed.push(id); }
    }
    return { gone, failed };
  }

  // ---------------------------------------------------------------------------------------------
  // THE COMMAND + ITS BUTTONS
  // ---------------------------------------------------------------------------------------------
  const pending = new Map(); // owner id -> { plan, keep, at }
  let busy = false;
  const handles = (i) => (i.isChatInputCommand() && i.commandName === 'channels')
    || ((i.isButton() || i.isChannelSelectMenu()) && i.customId.startsWith('channels:'));
  const say = (title, text, color = 0x2ecc71) => ({ content: '', components: [], allowedMentions: { parse: [] }, embeds: [new EmbedBuilder().setColor(color).setTitle(title).setDescription(text.slice(0, 4000))] });

  async function handle(i) {
    if (i.user.id !== i.guild.ownerId) return i.reply({ content: 'Only the server owner can use this.', flags: EPHEMERAL });
    if (busy) return i.reply({ content: 'I\'m still working on the last one. Give it a minute.', flags: EPHEMERAL });
    if (i.isChatInputCommand()) {
      await i.deferReply({ flags: EPHEMERAL });
      await i.guild.roles.fetch();
      await i.guild.channels.fetch();
      const lost = setup.missingPerms(i.guild);
      if (lost.length) return i.editReply({ content: `I'm missing these permissions: **${lost.join(', ')}**. Turn them on for my role in Server Settings > Roles.` });
      const trouble = await verify.trouble(i.guild);
      if (trouble) return i.editReply({ content: trouble });
      const keep = (setup.saved().keepChannels || []).filter((id) => i.guild.channels.cache.has(id));
      const plan = makePlan(i.guild, keep);
      if (plan.missing.length) return i.editReply({ content: `Some of my channels are gone (${plan.missing.join(', ')}). Run \`/setup\` first, then this again.` });
      pending.set(i.user.id, { plan, keep, at: Date.now() });
      return i.editReply(planMessage(i.guild, plan, keep));
    }
    const p = pending.get(i.user.id);
    if (i.customId === 'channels:cancel') { pending.delete(i.user.id); return i.update(say('Cancelled', 'Nothing was changed.', 0x95a5a6)); }
    if (!p || Date.now() - p.at > 14 * 60000) { pending.delete(i.user.id); return i.update(say('That took too long', 'Run the command again.', 0x95a5a6)); }
    if (i.customId === 'channels:keep') {
      p.keep = [...i.values];
      p.plan = makePlan(i.guild, p.keep);
      return i.update(planMessage(i.guild, p.plan, p.keep));
    }
    if (i.customId !== 'channels:go') return i.update(say('That button is old', 'Run the command again.', 0x95a5a6));
    pending.delete(i.user.id);
    busy = true;
    let deleting = false;
    try {
      await i.update(say('Building your channels...', 'This can take a minute or two.', 0x95a5a6));
      setup.saved().keepChannels = p.keep;
      const { made, reused, notes } = await build(i.guild, p.plan);
      deleting = true;
      // the channel this was typed in goes last, or the answer would have nowhere to go
      const typedIn = i.channel && i.channel.isThread() ? i.channel.parentId : i.channelId;
      const here = p.plan.old.filter((id) => id === typedIn);
      const { gone, failed } = await remove(i.guild, p.plan.old.filter((id) => id !== typedIn));
      if (!here.length) await remove(i.guild, p.plan.cats, true);
      if (failed.length) notes.push(`I couldn't delete ${mentions(failed, 1000)}. Delete those yourself.`);
      notes.push(`Everyone who is already here has to press Verify once in <#${layoutIds()['✅-verify']}>. Staff can see everything already.`);
      if (p.plan.more) notes.push(`${p.plan.more} old channels are left. Run \`/channels build\` again for those.`);
      const done = say('Your channels are ready', [
        `Made **${made}**, reused **${reused}** of yours, deleted **${gone + here.length}** old ones.`,
        ...notes.map((n) => `• ${n}`),
      ].join('\n'));
      await i.editReply(done).catch(() => {});
      if (here.length) {
        const log = i.guild.channels.cache.get(setup.saved().channels.alerts);
        if (log) await log.send({ embeds: done.embeds, allowedMentions: { parse: [] } }).catch(() => {});
        await remove(i.guild, here);
        await remove(i.guild, p.plan.cats, true);
      }
      setup.saved().oldChannels = p.plan.allOld.filter((id) => i.guild.channels.cache.has(id));
      setup.save();
      return undefined;
    } catch (err) {
      console.error('[channels] failed:', err);
      const hint = /onboarding/i.test(String(err.message)) ? '\nTurn off Onboarding in Server Settings first: it needs channels everyone can see.' : '';
      const left = deleting ? 'Some of the old channels may be left.' : 'None of your old channels were deleted.';
      return await i.editReply(say('Something stopped me', `${String(err.message).slice(0, 300)}${hint}\n\n${left} Fix that and run the command again, it carries on from where it got to.`, 0xe74c3c)).catch(() => {});
    } finally { busy = false; }
  }

  return { command: command.toJSON(), handles, handle };
};
