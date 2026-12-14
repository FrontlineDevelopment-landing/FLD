// Moderation + anti-raid (loaded by index.js, same bot as the tickets)
// Commands: /warn /warnings /clearwarns /mute /unmute /kick /ban /unban /purge /slowmode /lock /unlock
//           /lockdown /history /case /reason /note /userinfo /massban /announce
// Who can use what: config.json "moderation.permissions" (rank names from config.json "roles", lowest -> highest).
// Every action = a numbered case, logged to moderation.logChannelId, and the member gets a DM (with the appeal link).
// Anti-raid: join floods trigger an automatic lockdown, brand-new accounts are held back, auto-mod stops
// invite links / mass pings / spam / banned words. Server logs (edits, deletes, joins, leaves, roles) go to serverLogChannelId.
const fs = require('fs');
const path = require('path');
const {
  EmbedBuilder, PermissionFlagsBits, SlashCommandBuilder, ChannelType, MessageFlags, Events, AuditLogEvent,
  ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');

const EPHEMERAL = MessageFlags.Ephemeral;
const RANKS = ['trialMod', 'mod', 'admin', 'manager', 'founder'];
const RANK_NAMES = {
  trialMod: 'Trial Mod', mod: 'Mod', admin: 'Admin', manager: 'Manager', founder: 'Founder',
};
const COLORS = { warn: 0xf1c40f, mute: 0xe67e22, unmute: 0x2ecc71, kick: 0xe67e22, ban: 0xe74c3c, tempban: 0xe74c3c,
  unban: 0x2ecc71, note: 0x95a5a6, automod: 0x9b59b6, massban: 0x992d22, lockdown: 0xe74c3c };
const TITLE = { warn: 'Member Warned', mute: 'Member Muted', unmute: 'Member Unmuted', kick: 'Member Kicked', ban: 'Member Banned',
  tempban: 'Member Temporarily Banned', unban: 'Member Unbanned', note: 'Staff Note Added', massban: 'Mass Ban' };
const LABEL = { warn: 'Warning', mute: 'Mute', unmute: 'Unmute', kick: 'Kick', ban: 'Ban', tempban: 'Temp Ban', unban: 'Unban',
  note: 'Note', massban: 'Mass Ban' };

module.exports = function setupModeration(client, config, dataDir) {
  // (config.moderation stays the same object, so /setup can change the channels while the bot is running)
  const M = config.moderation = Object.assign({
    logChannelId: '', serverLogChannelId: '', appealLink: '', permissions: {}, muteLimits: {}, autoPunish: {},
    antiRaid: {}, automod: {}, alertRoleIds: [],
  }, config.moderation || {});
  const real = (id) => /^\d{15,25}$/.test(String(id || ''));
  const roleIds = config.roles = config.roles || {};
  const NAME = config.serverName;

  // ---------------------------------------------------------------------------------------------
  // SAVED DATA (moderation.json next to tickets.json)
  // ---------------------------------------------------------------------------------------------
  const FILE = path.join(dataDir, 'moderation.json');
  let data = { caseCounter: 0, cases: [], tempbans: [], lockdown: null };
  try { data = Object.assign(data, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch { /* first start */ }
  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(data, null, 2));
    fs.renameSync(FILE + '.tmp', FILE);
  }

  // ---------------------------------------------------------------------------------------------
  // RANKS + PERMISSIONS
  // ---------------------------------------------------------------------------------------------
  // -1 = not staff. Server owner / Administrator permission = above every rank.
  function levelOf(member) {
    if (!member) return -1;
    if (member.id === member.guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator)) return RANKS.length;
    let lvl = -1;
    RANKS.forEach((r, i) => { if (real(roleIds[r]) && member.roles.cache.has(roleIds[r])) lvl = Math.max(lvl, i); });
    return lvl;
  }
  const need = (action) => {
    const r = M.permissions[action];
    const i = RANKS.indexOf(r);
    return i === -1 ? RANKS.length : i; // unknown = owner/admin only
  };
  // "owner" = only the server owner (and anyone in moderation.ownerUserIds) - not even Administrators
  const isOwner = (member) => !!member && (member.id === member.guild.ownerId || (M.ownerUserIds || []).includes(member.id));
  const can = (member, action) => (M.permissions[action] === 'owner' ? isOwner(member) : levelOf(member) >= need(action));
  const rankNeeded = (action) => (M.permissions[action] === 'owner' ? 'the server owner' : (RANK_NAMES[M.permissions[action]] || 'Owner'));

  // can `mod` act on `target`? (lower rank, lower top role, not the owner, not the bot)
  function checkTarget(mod, target, action) {
    if (!target) return 'That person isn\'t in the server.';
    if (target.id === mod.id) return 'You can\'t do that to yourself.';
    if (target.id === client.user.id) return 'Nice try.';
    if (target.id === target.guild.ownerId) return 'You can\'t moderate the server owner.';
    if (levelOf(target) >= levelOf(mod) && levelOf(target) >= 0) return 'You can\'t moderate staff of the same or a higher rank.';
    if (target.roles.highest.position >= mod.roles.highest.position && mod.id !== mod.guild.ownerId) return 'Their top role is the same as or higher than yours.';
    if (action === 'mute' && !target.moderatable) return 'I can\'t mute them - move my role above theirs.';
    if (action === 'kick' && !target.kickable) return 'I can\'t kick them - move my role above theirs.';
    if (action === 'ban' && !target.bannable) return 'I can\'t ban them - move my role above theirs.';
    return null;
  }

  // ---------------------------------------------------------------------------------------------
  // HELPERS
  // ---------------------------------------------------------------------------------------------
  function parseDuration(s) {
    const m = /^(\d+)\s*(s|sec|m|min|h|hr|d|day|w|wk)s?$/i.exec(String(s || '').trim());
    if (!m) return null;
    const n = Number(m[1]);
    const unit = m[2][0].toLowerCase();
    return n * { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[unit];
  }
  function fmtDur(ms) {
    if (!ms) return 'Permanent';
    const parts = [];
    for (const [u, v] of [['d', 864e5], ['h', 36e5], ['m', 6e4]]) {
      if (ms >= v) { parts.push(Math.floor(ms / v) + u); ms %= v; }
    }
    return parts.join(' ') || '<1m';
  }
  const ts = (ms, f = 'R') => `<t:${Math.floor(ms / 1000)}:${f}>`;
  async function logTo(channelId, payload) {
    if (!real(channelId)) return;
    try { const ch = await client.channels.fetch(channelId); await ch.send(payload); } catch (e) { console.warn('[mod] log failed:', e.message); }
  }

  function addCase(type, user, mod, reason, extra = {}) {
    data.caseCounter += 1;
    const c = Object.assign({ id: data.caseCounter, type, userId: user.id, userTag: user.tag || user.username,
      modId: mod.id, modTag: mod.user ? mod.user.tag : (mod.tag || mod.username || 'Auto-Mod'), reason: reason || 'No reason provided', at: Date.now(), active: true }, extra);
    data.cases.push(c);
    if (data.cases.length > 50000) data.cases.splice(0, data.cases.length - 50000);
    save();
    return c;
  }
  function caseEmbed(c) {
    const e = new EmbedBuilder()
      .setTitle(`${TITLE[c.type] || LABEL[c.type] || c.type} | Case #${c.id}`)
      .setColor(COLORS[c.type] || config.brandColor)
      .addFields(
        { name: 'Member', value: `<@${c.userId}> (${c.userTag})\n\`${c.userId}\``, inline: true },
        { name: 'Moderator', value: c.modId === client.user.id ? 'Auto-Mod' : `<@${c.modId}>`, inline: true },
      )
      .setFooter({ text: `${NAME} Moderation` })
      .setTimestamp(c.at);
    if (c.duration) e.addFields({ name: 'Duration', value: `${fmtDur(c.duration)} (ends ${ts(c.at + c.duration)})`, inline: true });
    e.addFields({ name: 'Reason', value: String(c.reason).slice(0, 1024) });
    return e;
  }
  async function dmUser(user, c, guild) {
    const what = { warn: 'warned in', mute: 'muted in', kick: 'kicked from', ban: 'banned from', tempban: 'temporarily banned from' }[c.type];
    if (!what) return;
    const e = new EmbedBuilder()
      .setTitle(`You have been ${what} ${guild.name}`)
      .setColor(COLORS[c.type])
      .addFields({ name: 'Case', value: `#${c.id}`, inline: true }, { name: 'Date', value: ts(c.at, 'f'), inline: true }, { name: 'Reason', value: String(c.reason).slice(0, 1024) })
      .setFooter({ text: `${NAME} Moderation • Keep this case number if you appeal` })
      .setTimestamp(c.at);
    if (c.duration) e.addFields({ name: 'Duration', value: `${fmtDur(c.duration)} (ends ${ts(c.at + c.duration)})` });
    if ((c.type === 'ban' || c.type === 'tempban') && M.appealLink) e.addFields({ name: 'Appeal', value: `You can appeal in our Appeal Server: ${M.appealLink}\nInclude your case number **#${c.id}**.` });
    try { await user.send({ embeds: [e] }); return true; } catch { return false; }
  }
  const activeWarns = (userId) => data.cases.filter((c) => c.userId === userId && c.type === 'warn' && c.active);

  // warnings add up (config moderation.autoPunish, e.g. {"3": "mute:1h", "5": "mute:1d", "7": "kick"})
  async function autoPunish(guild, member, count) {
    const rule = M.autoPunish[String(count)];
    if (!rule || !member) return null;
    const [kind, dur] = String(rule).split(':');
    const reason = `Automatic: reached ${count} warnings`;
    try {
      if (kind === 'mute' && member.moderatable) {
        const ms = Math.min(parseDuration(dur) || 36e5, 28 * 864e5);
        await member.timeout(ms, reason);
        const c = addCase('mute', member.user, guild.members.me, reason, { duration: ms });
        await dmUser(member.user, c, guild);
        await logTo(M.logChannelId, { embeds: [caseEmbed(c)] });
        return `They reached ${count} warnings and were automatically muted for ${fmtDur(ms)}.`;
      }
      if (kind === 'kick' && member.kickable) {
        const c = addCase('kick', member.user, guild.members.me, reason);
        await dmUser(member.user, c, guild);
        await member.kick(reason);
        await logTo(M.logChannelId, { embeds: [caseEmbed(c)] });
        return `They reached ${count} warnings and were automatically kicked.`;
      }
      if (kind === 'ban' && member.bannable) {
        const c = addCase('ban', member.user, guild.members.me, reason);
        await dmUser(member.user, c, guild);
        await guild.members.ban(member.id, { reason });
        await logTo(M.logChannelId, { embeds: [caseEmbed(c)] });
        return `They reached ${count} warnings and were automatically banned.`;
      }
    } catch (e) { console.warn('[mod] auto-punish failed:', e.message); }
    return null;
  }

  // ---------------------------------------------------------------------------------------------
  // LOCKDOWN (anti-raid): nobody without a staff role can talk in public channels
  // ---------------------------------------------------------------------------------------------
  async function setLockdown(guild, on, by, reason) {
    const everyone = guild.roles.everyone;
    if (on) {
      if (data.lockdown) return 'The server is already locked down.';
      const locked = [];
      for (const ch of guild.channels.cache.values()) {
        if (![ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum].includes(ch.type)) continue;
        if (!ch.permissionsFor(everyone).has(PermissionFlagsBits.SendMessages)) continue;
        const ow = ch.permissionOverwrites.cache.get(everyone.id);
        const before = ow ? (ow.allow.has(PermissionFlagsBits.SendMessages) ? true : (ow.deny.has(PermissionFlagsBits.SendMessages) ? false : null)) : null;
        try {
          await ch.permissionOverwrites.edit(everyone, { SendMessages: false, SendMessagesInThreads: false, CreatePublicThreads: false }, { reason: 'Lockdown' });
          locked.push({ id: ch.id, before });
        } catch (e) { console.warn('[mod] lockdown skip', ch.name, e.message); }
      }
      data.lockdown = { at: Date.now(), by: by.id, reason, channels: locked };
      save();
      await logTo(M.logChannelId, {
        content: (M.alertRoleIds || []).filter(real).map((r) => `<@&${r}>`).join(' ') || null,
        embeds: [new EmbedBuilder().setTitle('🔒 Server Lockdown').setColor(COLORS.lockdown)
          .setDescription(`${locked.length} channels locked by ${by.id === client.user.id ? '**Anti-Raid**' : `<@${by.id}>`}.\n**Reason:** ${reason}\n\nUse \`/lockdown off\` when it's safe.`).setTimestamp()],
        allowedMentions: { roles: (M.alertRoleIds || []).filter(real) },
      });
      return `Locked ${locked.length} channels.`;
    }
    if (!data.lockdown) return 'The server isn\'t locked down.';
    let n = 0;
    for (const c of data.lockdown.channels) {
      const ch = guild.channels.cache.get(c.id);
      if (!ch) continue;
      try {
        await ch.permissionOverwrites.edit(everyone, { SendMessages: c.before, SendMessagesInThreads: null, CreatePublicThreads: null }, { reason: 'Lockdown lifted' });
        n++;
      } catch (e) { console.warn('[mod] unlock skip', ch.name, e.message); }
    }
    data.lockdown = null;
    save();
    await logTo(M.logChannelId, { embeds: [new EmbedBuilder().setTitle('🔓 Lockdown Lifted').setColor(0x2ecc71)
      .setDescription(`${n} channels unlocked by <@${by.id}>.`).setTimestamp()] });
    return `Unlocked ${n} channels.`;
  }

  // ---------------------------------------------------------------------------------------------
  // COMMANDS
  // ---------------------------------------------------------------------------------------------
  const userOpt = (o, req = true) => o.setName('user').setDescription('Member').setRequired(req);
  const reasonOpt = (o, req = false) => o.setName('reason').setDescription('Reason').setRequired(req).setMaxLength(500);
  const commands = [
    new SlashCommandBuilder().setName('warn').setDescription('Warn a member')
      .addUserOption((o) => userOpt(o)).addStringOption((o) => reasonOpt(o, true)),
    new SlashCommandBuilder().setName('warnings').setDescription('See a member\'s active warnings')
      .addUserOption((o) => userOpt(o)),
    new SlashCommandBuilder().setName('clearwarns').setDescription('Remove warnings from a member')
      .addUserOption((o) => userOpt(o))
      .addIntegerOption((o) => o.setName('case').setDescription('Only this case number (leave empty for all)')),
    new SlashCommandBuilder().setName('mute').setDescription('Time out a member')
      .addUserOption((o) => userOpt(o))
      .addStringOption((o) => o.setName('duration').setDescription('e.g. 10m, 1h, 1d (max 28d)').setRequired(true))
      .addStringOption((o) => reasonOpt(o, true)),
    new SlashCommandBuilder().setName('unmute').setDescription('Remove a time out')
      .addUserOption((o) => userOpt(o)).addStringOption((o) => reasonOpt(o)),
    new SlashCommandBuilder().setName('kick').setDescription('Kick a member')
      .addUserOption((o) => userOpt(o)).addStringOption((o) => reasonOpt(o, true)),
    new SlashCommandBuilder().setName('ban').setDescription('Ban someone (even if they already left)')
      .addUserOption((o) => userOpt(o)).addStringOption((o) => reasonOpt(o, true))
      .addStringOption((o) => o.setName('duration').setDescription('Temp ban, e.g. 3d, 7d (leave empty = permanent)'))
      .addIntegerOption((o) => o.setName('delete_days').setDescription('Delete their messages from the last X days (0-7)').setMinValue(0).setMaxValue(7)),
    new SlashCommandBuilder().setName('unban').setDescription('Unban someone')
      .addStringOption((o) => o.setName('user_id').setDescription('Their Discord user ID').setRequired(true))
      .addStringOption((o) => reasonOpt(o)),
    new SlashCommandBuilder().setName('purge').setDescription('Delete recent messages in this channel')
      .addIntegerOption((o) => o.setName('amount').setDescription('How many to check (1-100)').setRequired(true).setMinValue(1).setMaxValue(100))
      .addUserOption((o) => userOpt(o, false).setDescription('Only messages from this member'))
      .addStringOption((o) => o.setName('only').setDescription('Only certain messages').addChoices(
        { name: 'Bots', value: 'bots' }, { name: 'Links', value: 'links' }, { name: 'Files / images', value: 'files' })),
    new SlashCommandBuilder().setName('slowmode').setDescription('Set slowmode in this channel')
      .addIntegerOption((o) => o.setName('seconds').setDescription('0 = off, max 21600').setRequired(true).setMinValue(0).setMaxValue(21600)),
    new SlashCommandBuilder().setName('lock').setDescription('Stop members talking in this channel').addStringOption((o) => reasonOpt(o)),
    new SlashCommandBuilder().setName('unlock').setDescription('Let members talk in this channel again'),
    new SlashCommandBuilder().setName('lockdown').setDescription('Lock (or unlock) every public channel - for raids')
      .addStringOption((o) => o.setName('state').setDescription('On or off').setRequired(true).addChoices({ name: 'On', value: 'on' }, { name: 'Off', value: 'off' }))
      .addStringOption((o) => reasonOpt(o)),
    new SlashCommandBuilder().setName('history').setDescription('Every case for a member')
      .addUserOption((o) => userOpt(o)),
    new SlashCommandBuilder().setName('case').setDescription('Look up a case')
      .addIntegerOption((o) => o.setName('id').setDescription('Case number').setRequired(true)),
    new SlashCommandBuilder().setName('reason').setDescription('Change the reason on a case')
      .addIntegerOption((o) => o.setName('id').setDescription('Case number').setRequired(true))
      .addStringOption((o) => reasonOpt(o, true)),
    new SlashCommandBuilder().setName('note').setDescription('Add a private staff note to a member (they aren\'t told)')
      .addUserOption((o) => userOpt(o)).addStringOption((o) => o.setName('text').setDescription('The note').setRequired(true).setMaxLength(500)),
    new SlashCommandBuilder().setName('userinfo').setDescription('Info about a member')
      .addUserOption((o) => userOpt(o)),
    new SlashCommandBuilder().setName('massban').setDescription('Ban many accounts at once (raids) - IDs separated by spaces')
      .addStringOption((o) => o.setName('user_ids').setDescription('User IDs separated by spaces (max 50)').setRequired(true))
      .addStringOption((o) => reasonOpt(o, true)),
    new SlashCommandBuilder().setName('announce').setDescription('Post an announcement embed in this channel')
      .addStringOption((o) => o.setName('message').setDescription('The announcement (use \\n for new lines)').setRequired(true).setMaxLength(3500))
      .addStringOption((o) => o.setName('title').setDescription('Title').setMaxLength(200))
      .addBooleanOption((o) => o.setName('ping_everyone').setDescription('Ping @everyone?')),
  ].map((c) => c.setDMPermission(false).toJSON());
  // /groups and ?groups - for everyone: the Roblox groups (config.json "groups"; no groups listed = no command)
  const hasGroups = (config.groups || []).length > 0;
  if (hasGroups) commands.push(new SlashCommandBuilder().setName('groups').setDescription('Our Roblox groups').setDMPermission(false).toJSON());
  const NAMES = new Set(commands.map((c) => c.name));
  function groupsMessage() {
    const groups = (config.groups || []).slice(0, 10);
    const e = new EmbedBuilder().setColor(config.brandColor).setTitle(`${NAME} Groups`)
      .setDescription('Join the groups for the teams you want to be part of.\n\n'
        + groups.map((g) => `**${g.emoji ? g.emoji + ' ' : ''}[${g.name}](${g.url})**${g.about ? `\n-# ${g.about}` : ''}`).join('\n'))
      .setFooter({ text: NAME });
    const rows = [];
    for (let i = 0; i < groups.length; i += 5) {
      rows.push(new ActionRowBuilder().addComponents(groups.slice(i, i + 5).map((g) =>
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(g.short || g.name).setURL(g.url))));
    }
    return { embeds: [e], components: rows };
  }

  async function handle(interaction) {
    const { guild, member, options } = interaction;
    const name = interaction.commandName;
    if (name === 'groups') return interaction.reply(groupsMessage());
    if (frozen.has(member.id)) return interaction.reply({ content: 'Your moderation access is frozen by anti-nuke. Contact an HR.', flags: EPHEMERAL });
    const action = name === 'ban' && options.getString('duration') ? 'ban' : name;
    if (!can(member, action === 'warnings' || action === 'case' || action === 'userinfo' ? 'history' : action)) {
      return interaction.reply({ content: `Only **${rankNeeded(action === 'warnings' || action === 'case' || action === 'userinfo' ? 'history' : action)}**${M.permissions[action] === 'owner' ? '' : ' or higher'} can use /${name}.`, flags: EPHEMERAL });
    }
    const reason = (options.getString('reason') || '').trim() || 'No reason provided';
    const user = options.getUser('user');
    const target = user ? await guild.members.fetch(user.id).catch(() => null) : null;
    // confirmations are public and short (ERLC style); the full case goes to the mod log
    const done = (text, c) => interaction.reply({
      embeds: [new EmbedBuilder().setColor(c ? (COLORS[c.type] || config.brandColor) : config.brandColor)
        .setDescription(`✅ ${text}`).setFooter({ text: c ? `Case #${c.id} • ${NAME} Moderation` : `${NAME} Moderation` })],
    });

    switch (name) {
      case 'warn': {
        const err = checkTarget(member, target, 'warn');
        if (err) return interaction.reply({ content: err, flags: EPHEMERAL });
        const c = addCase('warn', user, member, reason);
        const dm = await dmUser(user, c, guild);
        await logTo(M.logChannelId, { embeds: [caseEmbed(c)] });
        const extra = await autoPunish(guild, target, activeWarns(user.id).length);
        const n = activeWarns(user.id).length;
        return done(`**${user.tag}** has been warned. They now have **${n}** active warning${n === 1 ? '' : 's'}.${dm ? '' : '\n-# Their DMs are closed, so they were not notified.'}${extra ? '\n' + extra : ''}`, c);
      }
      case 'warnings': {
        const list = activeWarns(user.id);
        const e = new EmbedBuilder().setTitle(`Warnings for ${user.tag}`).setColor(COLORS.warn)
          .setDescription(list.length ? list.slice(-15).map((c) => `**#${c.id}** ${ts(c.at)} by <@${c.modId}>\n${c.reason}`).join('\n\n') : 'No active warnings.');
        return interaction.reply({ embeds: [e], flags: EPHEMERAL });
      }
      case 'clearwarns': {
        const only = options.getInteger('case');
        let n = 0;
        for (const c of activeWarns(user.id)) if (!only || c.id === only) { c.active = false; n++; }
        save();
        await logTo(M.logChannelId, { embeds: [new EmbedBuilder().setTitle('Warnings Cleared').setColor(0x2ecc71)
          .setDescription(`<@${member.id}> cleared ${n} warning(s) from <@${user.id}>${only ? ` (case #${only})` : ''}.`).setTimestamp()] });
        return interaction.reply({ content: `Cleared ${n} warning(s) from **${user.tag}**.`, flags: EPHEMERAL });
      }
      case 'mute': {
        const err = checkTarget(member, target, 'mute');
        if (err) return interaction.reply({ content: err, flags: EPHEMERAL });
        const ms = parseDuration(options.getString('duration'));
        if (!ms) return interaction.reply({ content: 'Use a duration like `10m`, `1h`, `1d`.', flags: EPHEMERAL });
        if (ms > 28 * 864e5) return interaction.reply({ content: 'Discord only allows mutes up to 28 days.', flags: EPHEMERAL });
        const myRank = RANKS[Math.min(levelOf(member), RANKS.length - 1)];
        const limit = parseDuration(M.muteLimits[myRank]);
        if (limit && ms > limit && levelOf(member) < RANKS.length) {
          return interaction.reply({ content: `${RANK_NAMES[myRank]}s can mute for up to ${fmtDur(limit)}.`, flags: EPHEMERAL });
        }
        await target.timeout(ms, `${member.user.tag}: ${reason}`);
        const c = addCase('mute', user, member, reason, { duration: ms });
        await dmUser(user, c, guild);
        await logTo(M.logChannelId, { embeds: [caseEmbed(c)] });
        return done(`**${user.tag}** has been muted for **${fmtDur(ms)}**.`, c);
      }
      case 'unmute': {
        if (!target) return interaction.reply({ content: 'They aren\'t in the server.', flags: EPHEMERAL });
        if (!target.isCommunicationDisabled()) return interaction.reply({ content: 'They aren\'t muted.', flags: EPHEMERAL });
        await target.timeout(null, `${member.user.tag}: ${reason}`);
        const c = addCase('unmute', user, member, reason);
        await logTo(M.logChannelId, { embeds: [caseEmbed(c)] });
        return done(`**${user.tag}** has been unmuted.`, c);
      }
      case 'kick': {
        const err = checkTarget(member, target, 'kick');
        if (err) return interaction.reply({ content: err, flags: EPHEMERAL });
        const c = addCase('kick', user, member, reason);
        await dmUser(user, c, guild);
        await target.kick(`${member.user.tag}: ${reason}`);
        await logTo(M.logChannelId, { embeds: [caseEmbed(c)] });
        await track(guild, member.id, 'kick', user.id);
        if (frozen.has(member.id)) return interaction.reply({ content: 'Anti-nuke stopped you: too many kicks too fast. HR has been alerted.' });
        return done(`**${user.tag}** has been kicked from the server.`, c);
      }
      case 'ban': {
        if (target) {
          const err = checkTarget(member, target, 'ban');
          if (err) return interaction.reply({ content: err, flags: EPHEMERAL });
        }
        const durText = options.getString('duration');
        const ms = durText ? parseDuration(durText) : null;
        if (durText && !ms) return interaction.reply({ content: 'Use a duration like `3d`, `7d`, `2w`.', flags: EPHEMERAL });
        const c = addCase(ms ? 'tempban' : 'ban', user, member, reason, ms ? { duration: ms } : {});
        if (target) await dmUser(user, c, guild);
        await guild.members.ban(user.id, { reason: `${member.user.tag}: ${reason}`, deleteMessageSeconds: (options.getInteger('delete_days') || 0) * 86400 });
        if (ms) { data.tempbans.push({ userId: user.id, until: Date.now() + ms, caseId: c.id }); save(); }
        await logTo(M.logChannelId, { embeds: [caseEmbed(c)] });
        await track(guild, member.id, 'ban', user.id);
        if (frozen.has(member.id)) return interaction.reply({ content: 'Anti-nuke stopped you: too many bans too fast. Your bans were undone and HR has been alerted.' });
        return done(`**${user.tag}** has been banned${ms ? ` for **${fmtDur(ms)}**` : ' permanently'}.`, c);
      }
      case 'unban': {
        const id = (options.getString('user_id') || '').replace(/\D/g, '');
        if (!real(id)) return interaction.reply({ content: 'That isn\'t a valid user ID.', flags: EPHEMERAL });
        const ban = await guild.bans.fetch(id).catch(() => null);
        if (!ban) return interaction.reply({ content: 'That user isn\'t banned.', flags: EPHEMERAL });
        await guild.bans.remove(id, `${member.user.tag}: ${reason}`);
        data.tempbans = data.tempbans.filter((t) => t.userId !== id);
        const c = addCase('unban', ban.user, member, reason);
        await logTo(M.logChannelId, { embeds: [caseEmbed(c)] });
        return done(`**${ban.user.tag}** has been unbanned.`, c);
      }
      case 'purge': {
        await interaction.deferReply({ flags: EPHEMERAL });
        const amount = options.getInteger('amount');
        const only = options.getString('only');
        let msgs = [...(await interaction.channel.messages.fetch({ limit: amount })).values()];
        if (user) msgs = msgs.filter((m) => m.author.id === user.id);
        if (only === 'bots') msgs = msgs.filter((m) => m.author.bot);
        if (only === 'links') msgs = msgs.filter((m) => /https?:\/\//i.test(m.content));
        if (only === 'files') msgs = msgs.filter((m) => m.attachments.size > 0);
        const deleted = await interaction.channel.bulkDelete(msgs, true); // (Discord can't bulk delete messages older than 14 days)
        await logTo(M.logChannelId, { embeds: [new EmbedBuilder().setTitle('Messages Purged').setColor(COLORS.note)
          .setDescription(`<@${member.id}> deleted **${deleted.size}** message(s) in <#${interaction.channelId}>${user ? ` from <@${user.id}>` : ''}${only ? ` (${only})` : ''}.`).setTimestamp()] });
        return interaction.editReply(`Deleted ${deleted.size} message(s).`);
      }
      case 'slowmode': {
        const s = options.getInteger('seconds');
        await interaction.channel.setRateLimitPerUser(s, `${member.user.tag}`);
        return interaction.reply({ content: s ? `Slowmode set to ${s}s.` : 'Slowmode off.' });
      }
      case 'lock':
      case 'unlock': {
        const lock = name === 'lock';
        await interaction.channel.permissionOverwrites.edit(guild.roles.everyone, { SendMessages: lock ? false : null }, { reason: member.user.tag });
        await logTo(M.logChannelId, { embeds: [new EmbedBuilder().setTitle(lock ? '🔒 Channel Locked' : '🔓 Channel Unlocked').setColor(lock ? COLORS.ban : 0x2ecc71)
          .setDescription(`<#${interaction.channelId}> by <@${member.id}>${lock ? `\n**Reason:** ${reason}` : ''}`).setTimestamp()] });
        return interaction.reply({ embeds: [new EmbedBuilder().setColor(lock ? COLORS.ban : 0x2ecc71)
          .setDescription(lock ? `🔒 This channel has been locked by staff.${reason !== 'No reason provided' ? `\n**Reason:** ${reason}` : ''}` : '🔓 This channel has been unlocked.')] });
      }
      case 'lockdown': {
        await interaction.deferReply({ flags: EPHEMERAL });
        const msg = await setLockdown(guild, options.getString('state') === 'on', member, reason);
        return interaction.editReply(msg);
      }
      case 'history': {
        const list = data.cases.filter((c) => c.userId === user.id);
        const counts = {};
        for (const c of list) counts[c.type] = (counts[c.type] || 0) + 1;
        const e = new EmbedBuilder().setTitle(`History for ${user.tag}`).setColor(config.brandColor).setThumbnail(user.displayAvatarURL())
          .setDescription((Object.keys(counts).length ? Object.entries(counts).map(([k, v]) => `**${LABEL[k] || k}:** ${v}`).join(' • ') + '\n\n' : '')
            + (list.length ? list.slice(-12).reverse().map((c) => `**#${c.id} ${LABEL[c.type] || c.type}**${c.type === 'warn' && !c.active ? ' (cleared)' : ''} ${ts(c.at)} by ${c.modId === client.user.id ? 'Auto-Mod' : `<@${c.modId}>`}\n${String(c.reason).slice(0, 150)}`).join('\n\n') : 'Clean record.'));
        return interaction.reply({ embeds: [e], flags: EPHEMERAL });
      }
      case 'case': {
        const c = data.cases.find((x) => x.id === options.getInteger('id'));
        if (!c) return interaction.reply({ content: 'No case with that number.', flags: EPHEMERAL });
        return interaction.reply({ embeds: [caseEmbed(c)], flags: EPHEMERAL });
      }
      case 'reason': {
        const c = data.cases.find((x) => x.id === options.getInteger('id'));
        if (!c) return interaction.reply({ content: 'No case with that number.', flags: EPHEMERAL });
        if (c.modId !== member.id && levelOf(member) < need('clearwarns')) return interaction.reply({ content: 'You can only edit your own cases.', flags: EPHEMERAL });
        c.reason = reason;
        save();
        return done(`The reason for case **#${c.id}** has been updated.`, c);
      }
      case 'note': {
        const c = addCase('note', user, member, options.getString('text'), { active: false });
        await logTo(M.logChannelId, { embeds: [caseEmbed(c)] });
        return done(`A staff note has been added to **${user.tag}**.`, c);
      }
      case 'userinfo': {
        const list = data.cases.filter((c) => c.userId === user.id);
        const e = new EmbedBuilder().setTitle(user.tag).setColor(config.brandColor).setThumbnail(user.displayAvatarURL())
          .addFields(
            { name: 'User ID', value: `\`${user.id}\``, inline: true },
            { name: 'Account created', value: ts(user.createdTimestamp), inline: true },
            { name: 'Joined server', value: target ? ts(target.joinedTimestamp) : 'Not in server', inline: true },
            { name: 'Staff rank', value: target && levelOf(target) >= 0 ? (RANK_NAMES[RANKS[Math.min(levelOf(target), RANKS.length - 1)]] || 'Owner') : 'None', inline: true },
            { name: 'Active warnings', value: String(activeWarns(user.id).length), inline: true },
            { name: 'Total cases', value: String(list.length), inline: true },
          );
        if (target) e.addFields({ name: 'Roles', value: target.roles.cache.filter((r) => r.id !== guild.id).sort((a, b) => b.position - a.position).map((r) => `<@&${r.id}>`).slice(0, 20).join(' ') || 'None' });
        return interaction.reply({ embeds: [e], flags: EPHEMERAL });
      }
      case 'massban': {
        await interaction.deferReply({ flags: EPHEMERAL });
        const ids = [...new Set((options.getString('user_ids').match(/\d{15,25}/g) || []))].slice(0, 50);
        let ok = 0;
        const failed = [];
        for (const id of ids) {
          const m = await guild.members.fetch(id).catch(() => null);
          if (m && checkTarget(member, m, 'ban')) { failed.push(id); continue; }
          try { await guild.members.ban(id, { reason: `Mass ban by ${member.user.tag}: ${reason}`, deleteMessageSeconds: 86400 }); ok++; } catch { failed.push(id); }
        }
        const c = addCase('massban', { id: '0', tag: `${ok} accounts` }, member, `${reason}\nIDs: ${ids.join(', ')}`.slice(0, 1000));
        await logTo(M.logChannelId, { embeds: [caseEmbed(c)] });
        return interaction.editReply(`Banned ${ok}/${ids.length}.${failed.length ? ` Couldn't ban: ${failed.join(', ')}` : ''}`);
      }
      case 'announce': {
        const text = options.getString('message').replace(/\\n/g, '\n');
        const ping = options.getBoolean('ping_everyone');
        const e = new EmbedBuilder().setColor(config.brandColor).setDescription(text).setFooter({ text: `${NAME} • ${member.displayName}` }).setTimestamp();
        if (options.getString('title')) e.setTitle(options.getString('title'));
        await interaction.channel.send({ content: ping ? '@everyone' : null, embeds: [e], allowedMentions: { parse: ping ? ['everyone'] : [] } });
        return interaction.reply({ content: 'Posted.', flags: EPHEMERAL });
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------------------------
  // PREFIX COMMANDS (?ban @user 20d reason, ?purge 10 ...) - same actions as the slash commands
  // ---------------------------------------------------------------------------------------------
  const PREFIX = M.prefix || '?';
  const SPECS = {
    warn: { args: ['user', 'reason+'], usage: 'warn <user> <reason>', example: 'warn @John Spamming in general', about: 'Warn a member' },
    mute: { args: ['user', 'duration', 'reason+'], usage: 'mute <user> <duration> <reason>', example: 'mute @John 1h Disrespect', about: 'Time out a member' },
    unmute: { args: ['user', 'reason*'], usage: 'unmute <user> [reason]', example: 'unmute @John Appealed', about: 'Remove a time out' },
    kick: { args: ['user', 'reason+'], usage: 'kick <user> <reason>', example: 'kick @John Fail RP', about: 'Kick a member' },
    ban: { args: ['user', 'duration?', 'reason+'], usage: 'ban <user or ID> [duration] <reason>', example: 'ban @John 20d Exploiting', about: 'Ban a member (temporary if you add a duration)' },
    unban: { args: ['user_id', 'reason*'], usage: 'unban <user ID> [reason]', example: 'unban 123456789012345678 Appeal accepted', about: 'Unban someone' },
    purge: { args: ['amount', 'user?'], usage: 'purge <amount> [user]', example: 'purge 25 @John', about: 'Delete recent messages' },
    slowmode: { args: ['seconds'], usage: 'slowmode <seconds>', example: 'slowmode 10', about: 'Set slowmode (0 = off)' },
    lock: { args: ['reason*'], usage: 'lock [reason]', example: 'lock Too heated', about: 'Lock this channel' },
    unlock: { args: [], usage: 'unlock', example: 'unlock', about: 'Unlock this channel' },
    lockdown: { args: ['state', 'reason*'], usage: 'lockdown <on|off> [reason]', example: 'lockdown on Raid', about: 'Lock every public channel' },
    warnings: { args: ['user'], usage: 'warnings <user>', example: 'warnings @John', about: 'Active warnings' },
    history: { args: ['user'], usage: 'history <user>', example: 'history @John', about: 'Full moderation record' },
    case: { args: ['id'], usage: 'case <number>', example: 'case 42', about: 'Look up a case' },
    reason: { args: ['id', 'reason+'], usage: 'reason <case> <new reason>', example: 'reason 42 RDM at spawn', about: 'Change a case reason' },
    note: { args: ['user', 'text+'], usage: 'note <user> <note>', example: 'note @John Was warned verbally in VC', about: 'Private staff note' },
    userinfo: { args: ['user'], usage: 'userinfo <user>', example: 'userinfo @John', about: 'Member info + record' },
    clearwarns: { args: ['user', 'case?'], usage: 'clearwarns <user> [case]', example: 'clearwarns @John', about: 'Remove warnings' },
    massban: { args: ['user_ids+'], usage: 'massban <ID ID ID...> | <reason>', example: 'massban 1111 2222 3333 | Raid', about: 'Ban many accounts at once' },
  };
  const ALIASES = { w: 'warn', m: 'mute', timeout: 'mute', to: 'mute', um: 'unmute', untimeout: 'unmute', k: 'kick', b: 'ban',
    ub: 'unban', clear: 'purge', p: 'purge', sm: 'slowmode', h: 'history', ui: 'userinfo', whois: 'userinfo', warns: 'warnings', c: 'case' };
  const SPEC_ACTION = { warnings: 'history', case: 'history', userinfo: 'history' };

  async function resolveUser(token, guild) {
    if (!token) return null;
    const id = (/^<@!?(\d{15,25})>$/.exec(token) || [])[1] || (/^\d{15,25}$/.test(token) ? token : null);
    if (id) return client.users.fetch(id).catch(() => null);
    const low = token.toLowerCase().replace(/^@/, '');
    const m = guild.members.cache.find((x) => x.user.username.toLowerCase() === low || x.displayName.toLowerCase() === low);
    return m ? m.user : null;
  }
  async function parseArgs(name, tokens, guild) {
    const opts = {};
    const t = [...tokens];
    for (const arg of SPECS[name].args) {
      if (arg === 'user' || arg === 'user?') {
        const tok = t[0];
        if (!tok) { if (arg === 'user?') continue; return { error: 'You need to say **who** (mention them or paste their user ID).' }; }
        const u = await resolveUser(tok, guild);
        if (!u) { if (arg === 'user?') continue; return { error: `I couldn't find a user called \`${tok.slice(0, 40)}\`. Mention them or use their user ID.` }; }
        t.shift();
        opts.user = u;
      } else if (arg === 'user_id') {
        const tok = (t.shift() || '').replace(/[<@!>]/g, '');
        if (!/^\d{15,25}$/.test(tok)) return { error: 'You need to give a valid **user ID** (right-click them > Copy User ID).' };
        opts.user_id = tok;
      } else if (arg === 'duration' || arg === 'duration?') {
        const tok = t[0];
        if (tok && parseDuration(tok)) { opts.duration = t.shift(); continue; }
        if (arg === 'duration?') continue;
        return { error: tok ? `\`${tok.slice(0, 20)}\` isn't a valid duration. Use something like \`30m\`, \`1h\`, \`7d\`.` : 'You need to give a **duration**, like `30m`, `1h` or `7d`.' };
      } else if (arg === 'reason+' || arg === 'text+') {
        const text = t.splice(0).join(' ').trim();
        if (!text) return { error: arg === 'text+' ? 'You need to write the **note**.' : 'You need to give a **reason**.' };
        opts[arg === 'text+' ? 'text' : 'reason'] = text.slice(0, 500);
      } else if (arg === 'reason*') {
        const text = t.splice(0).join(' ').trim();
        if (text) opts.reason = text.slice(0, 500);
      } else if (arg === 'amount' || arg === 'seconds' || arg === 'id' || arg === 'case?') {
        const tok = t[0];
        const n = Number(tok);
        if (arg === 'case?' && (!tok || !Number.isInteger(n))) continue;
        const [min, max, label] = { amount: [1, 100, 'number of messages (1-100)'], seconds: [0, 21600, 'number of seconds (0-21600)'],
          id: [1, 1e9, 'case number'], 'case?': [1, 1e9, 'case number'] }[arg];
        if (!tok || !Number.isInteger(n) || n < min || n > max) return { error: `You need to give a valid **${label}**.` };
        t.shift();
        opts[arg === 'case?' ? 'case' : arg] = n;
      } else if (arg === 'state') {
        const tok = (t.shift() || '').toLowerCase();
        if (tok !== 'on' && tok !== 'off') return { error: 'Say **on** or **off**.' };
        opts.state = tok;
      } else if (arg === 'user_ids+') {
        const [ids, reason] = t.splice(0).join(' ').split('|');
        if (!(ids || '').match(/\d{15,25}/)) return { error: 'You need to give at least one **user ID**.' };
        if (!(reason || '').trim()) return { error: 'Add a **reason** after a `|`, e.g. `| Raid`.' };
        opts.user_ids = ids;
        opts.reason = reason.trim().slice(0, 500);
      }
    }
    return { opts };
  }
  function usageEmbed(name, problem) {
    const sp = SPECS[name];
    return new EmbedBuilder().setColor(0xe74c3c).setTitle('Incorrect Usage')
      .setDescription(`❌ ${problem}`)
      .addFields({ name: 'Usage', value: `\`${PREFIX}${sp.usage}\`` }, { name: 'Example', value: `\`${PREFIX}${sp.example}\`` })
      .setFooter({ text: `<> = required • [] = optional • ${NAME} Moderation` });
  }
  function helpEmbed(member) {
    const lvl = levelOf(member);
    const mine = Object.entries(SPECS).filter(([n]) => can(member, SPEC_ACTION[n] || n)); void lvl;
    return new EmbedBuilder().setColor(config.brandColor).setTitle(`${NAME} Moderation`)
      .setDescription(`Commands you can use (prefix \`${PREFIX}\` or \`/\`):\n\n`
        + mine.map(([, sp]) => `\`${PREFIX}${sp.usage}\`\n-# ${sp.about}`).join('\n'))
      .setFooter({ text: 'Durations: 30m, 1h, 7d, 2w • <> = required • [] = optional' });
  }
  // make a prefix command look like a slash command so the same code runs it
  function prefixInteraction(message, name, opts) {
    const send = async (payload) => {
      const p = typeof payload === 'string' ? { content: payload } : { ...payload };
      delete p.flags;
      const isError = p.content && !(p.embeds && p.embeds.length);
      if (isError) { p.embeds = [new EmbedBuilder().setColor(0xe74c3c).setDescription(`❌ ${p.content}`)]; p.content = null; }
      const sent = await message.reply({ ...p, allowedMentions: { parse: [], repliedUser: false } })
        .catch(() => message.channel.send({ ...p, allowedMentions: { parse: [] } }));
      if (isError && sent) setTimeout(() => { sent.delete().catch(() => {}); message.delete().catch(() => {}); }, 12000);
      return sent;
    };
    return {
      commandName: name, guild: message.guild, member: message.member, user: message.author,
      channel: message.channel, channelId: message.channelId,
      options: {
        getString: (k) => (opts[k] ?? null), getInteger: (k) => (opts[k] ?? null), getBoolean: (k) => (opts[k] ?? null),
        getUser: (k) => (opts[k] ?? null), getMember: () => null,
      },
      reply: send, editReply: send, deferReply: async () => {}, deferred: false, replied: false,
    };
  }
  async function handlePrefix(message) {
    const body = message.content.slice(PREFIX.length).trim();
    if (!body) return false;
    const [raw, ...rest] = body.split(/\s+/);
    const name = ALIASES[raw.toLowerCase()] || raw.toLowerCase();
    if (hasGroups && (name === 'groups' || name === 'group')) { // everyone can use this one
      await message.reply({ ...groupsMessage(), allowedMentions: { repliedUser: false } });
      return true;
    }
    if (levelOf(message.member) < 0) return false; // members typing ?ban get nothing
    if (['help', 'cmds', 'commands', 'modhelp'].includes(name)) {
      await message.reply({ embeds: [helpEmbed(message.member)], allowedMentions: { repliedUser: false } });
      return true;
    }
    if (!SPECS[name]) return false;
    if (!can(message.member, SPEC_ACTION[name] || name)) {
      const r = await message.reply({ embeds: [new EmbedBuilder().setColor(0xe74c3c)
        .setDescription(`❌ Only **${rankNeeded(SPEC_ACTION[name] || name)}**${M.permissions[SPEC_ACTION[name] || name] === 'owner' ? '' : ' or higher'} can use \`${PREFIX}${name}\`.`)], allowedMentions: { repliedUser: false } });
      setTimeout(() => { r.delete().catch(() => {}); message.delete().catch(() => {}); }, 12000);
      return true;
    }
    const parsed = await parseArgs(name, rest, message.guild);
    if (parsed.error) {
      const r = await message.reply({ embeds: [usageEmbed(name, parsed.error)], allowedMentions: { repliedUser: false } });
      setTimeout(() => r.delete().catch(() => {}), 25000);
      return true;
    }
    if (name === 'purge') await message.delete().catch(() => {});
    const fake = prefixInteraction(message, name, parsed.opts);
    try {
      await handle(fake);
    } catch (e) {
      console.warn('[mod] prefix command failed:', e);
      await fake.reply(`Something went wrong: ${String(e.message).slice(0, 150)}. Check my role is above theirs and I have the right permissions.`);
    }
    return true;
  }

  // ---------------------------------------------------------------------------------------------
  // AUTO-MOD
  // ---------------------------------------------------------------------------------------------
  const A = Object.assign({ enabled: true, blockInvites: true, maxMentions: 20, mentionSpamTotal: 15, mentionSpamWindowSeconds: 60,
    spamMessages: 6, spamWindowSeconds: 5, spamMuteMinutes: 10, bannedWords: [], exemptRoleIds: [], exemptChannelIds: [],
    inviteRoleIds: [], inviteChannelIds: [] }, M.automod);
  // invite links ARE allowed for these roles (e.g. Private Server Owner) and in these channels (e.g. private server ads);
  // everything else in auto-mod still applies to them
  const inviteAllowed = (message) => message.member.roles.cache.some((r) => (A.inviteRoleIds || []).includes(r.id))
    || (A.inviteChannelIds || []).includes(message.channelId);
  const recent = new Map(); // userId -> [timestamps]
  const pingLog = new Map(); // userId -> [{ t, n }]
  const INVITE = /(discord\.(gg|io|me|li)|discord(app)?\.com\/invite)\/[a-z0-9-]+/i;
  const normalize = (s) => s.toLowerCase().replace(/[0@]/g, 'o').replace(/[1!|]/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/[5$]/g, 's').replace(/[^a-z]/g, '');
  async function automodHit(message, what, mute) {
    try { await message.delete(); } catch { /* gone */ }
    const member = message.member;
    const reason = `Auto-Mod: ${what}`;
    const c = addCase(mute ? 'mute' : 'warn', message.author, message.guild.members.me, reason, mute ? { duration: mute } : {});
    if (mute && member.moderatable) await member.timeout(mute, reason).catch(() => {});
    await dmUser(message.author, c, message.guild);
    await logTo(M.logChannelId, { embeds: [caseEmbed(c).setTitle(`Auto-Mod | ${what} | Case #${c.id}`).setColor(COLORS.automod)
      .addFields({ name: 'Message', value: (message.content || '(no text)').slice(0, 1000) }, { name: 'Channel', value: `<#${message.channelId}>`, inline: true })] });
    if (!mute) await autoPunish(message.guild, member, activeWarns(message.author.id).length);
    const note = await message.channel.send({ content: `<@${message.author.id}> ${what.toLowerCase()} isn't allowed here.`, allowedMentions: { users: [message.author.id] } }).catch(() => null);
    if (note) setTimeout(() => note.delete().catch(() => {}), 6000);
  }
  async function onMessage(message) {
    if (!config.ready || message.author.bot || !message.guild || !message.member) return;
    if (message.content.startsWith(PREFIX) && (await handlePrefix(message))) return;
    if (!A.enabled) return;
    if (levelOf(message.member) >= 0) return; // staff are trusted
    if (message.member.roles.cache.some((r) => A.exemptRoleIds.includes(r.id)) || A.exemptChannelIds.includes(message.channelId)) return;
    const text = message.content || '';
    if (A.blockInvites && INVITE.test(text) && !inviteAllowed(message)) return automodHit(message, 'Posting server invites');
    // mass pinging: one normal message with a few pings is fine - only act when they keep pinging
    // (mentionSpamTotal pings across 2+ messages inside mentionSpamWindowSeconds), or one message is extreme
    const pings = message.mentions.users.size + message.mentions.roles.size + (message.mentions.everyone ? 5 : 0);
    if (pings) {
      const at = Date.now();
      const hits = (pingLog.get(message.author.id) || []).filter((h) => at - h.t < A.mentionSpamWindowSeconds * 1000);
      hits.push({ t: at, n: pings });
      pingLog.set(message.author.id, hits);
      const total = hits.reduce((s, h) => s + h.n, 0);
      if (pings >= A.maxMentions || (hits.length >= 2 && total >= A.mentionSpamTotal)) {
        pingLog.delete(message.author.id);
        return automodHit(message, 'Mass pinging', 60 * 6e4);
      }
    }
    if (A.bannedWords.length) {
      const n = normalize(text);
      if (A.bannedWords.some((w) => w && n.includes(normalize(w)))) return automodHit(message, 'Banned word');
    }
    // spam: too many messages too fast -> short mute + clear what they just sent
    const now = Date.now();
    const list = (recent.get(message.author.id) || []).filter((t) => now - t < A.spamWindowSeconds * 1000);
    list.push(now);
    recent.set(message.author.id, list);
    if (list.length >= A.spamMessages) {
      recent.delete(message.author.id);
      const theirs = [...(await message.channel.messages.fetch({ limit: 30 }).catch(() => new Map())).values()]
        .filter((m) => m.author.id === message.author.id && now - m.createdTimestamp < 20000);
      await message.channel.bulkDelete(theirs, true).catch(() => {});
      return automodHit(message, 'Spamming', A.spamMuteMinutes * 6e4);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // ANTI-RAID: join floods + brand-new accounts
  // ---------------------------------------------------------------------------------------------
  const R = Object.assign({ enabled: true, joinBurst: 8, joinWindowSeconds: 20, autoLockdown: true,
    minAccountAgeDays: 3, newAccountAction: 'timeout', newAccountTimeoutHours: 12, raidKickNewAccounts: true }, M.antiRaid);
  let joins = [];
  let raidMode = false;
  async function onJoin(member) {
    if (!config.ready || member.guild.id !== config.guildId) return;
    const ageDays = (Date.now() - member.user.createdTimestamp) / 864e5;
    const now = Date.now();
    joins = joins.filter((t) => now - t < R.joinWindowSeconds * 1000);
    joins.push(now);
    if (R.enabled && R.autoLockdown && !raidMode && joins.length >= R.joinBurst) {
      raidMode = true;
      setTimeout(() => { raidMode = false; }, 15 * 6e4);
      await setLockdown(member.guild, true, client.user, `Anti-Raid: ${joins.length} joins in ${R.joinWindowSeconds}s`);
    }
    if (R.enabled && ageDays < R.minAccountAgeDays) {
      const reason = `Anti-Raid: account is only ${ageDays < 1 ? Math.round(ageDays * 24) + ' hours' : Math.floor(ageDays) + ' days'} old`;
      try {
        if ((raidMode && R.raidKickNewAccounts) || R.newAccountAction === 'kick') {
          await member.send(`You were removed from **${member.guild.name}** because your account is very new. Please try again in a few days.`).catch(() => {});
          await member.kick(reason);
          await logTo(M.logChannelId, { embeds: [new EmbedBuilder().setTitle('Anti-Raid | New Account Kicked').setColor(COLORS.automod)
            .setDescription(`<@${member.id}> (${member.user.tag})\n${reason}`).setTimestamp()] });
        } else if (R.newAccountAction === 'timeout' && member.moderatable) {
          await member.timeout(R.newAccountTimeoutHours * 36e5, reason);
          await logTo(M.logChannelId, { embeds: [new EmbedBuilder().setTitle('Anti-Raid | New Account Held').setColor(COLORS.automod)
            .setDescription(`<@${member.id}> (${member.user.tag}) is muted for ${R.newAccountTimeoutHours}h.\n${reason}\nUse \`/unmute\` if they're legit.`).setTimestamp()] });
        }
      } catch (e) { console.warn('[mod] anti-raid action failed:', e.message); }
    }
    await logTo(M.serverLogChannelId, { embeds: [new EmbedBuilder().setTitle('Member Joined').setColor(0x2ecc71).setThumbnail(member.user.displayAvatarURL())
      .setDescription(`<@${member.id}> (${member.user.tag})\nAccount created ${ts(member.user.createdTimestamp)}${ageDays < 7 ? ' ⚠️ **new account**' : ''}`)
      .setFooter({ text: `ID ${member.id} • ${member.guild.memberCount} members` }).setTimestamp()] });
  }

  // ---------------------------------------------------------------------------------------------
  // ANTI-NUKE: a staff account (rogue or hacked) banning / kicking / deleting channels or roles in a burst
  // gets every role the bot can remove taken off + a 7 day time out, the people it banned are unbanned,
  // and HR + the owner are alerted. Limits are high on purpose so normal moderation never trips it.
  // The server owner and moderation.antiNuke.trustedUserIds are never touched.
  // ---------------------------------------------------------------------------------------------
  const N = Object.assign({ enabled: true, windowSeconds: 60, undoBans: true, trustedUserIds: [] }, M.antiNuke);
  N.limits = Object.assign({ ban: 5, kick: 5, channelDelete: 3, roleDelete: 3 }, (M.antiNuke || {}).limits);
  const nukeLog = new Map(); // executorId -> {kind: [{t, target}]}
  const frozen = new Set();  // caught accounts: their bot commands are refused
  const NUKE_WORDS = { ban: 'bans', kick: 'kicks', channelDelete: 'channel deletions', roleDelete: 'role deletions' };
  const trusted = (guild, id) => id === client.user.id || id === guild.ownerId
    || (M.ownerUserIds || []).includes(id) || N.trustedUserIds.includes(id);
  async function track(guild, executorId, kind, targetId) {
    if (!config.ready || !N.enabled || !executorId || trusted(guild, executorId)) return;
    if (frozen.has(executorId)) { // already caught - undo anything else that slipped through
      if (kind === 'ban' && N.undoBans && targetId) await guild.bans.remove(targetId, 'Anti-nuke: undoing ban by a frozen account').catch(() => {});
      return;
    }
    const now = Date.now();
    const rec = nukeLog.get(executorId) || {};
    const list = (rec[kind] || []).filter((x) => now - x.t < N.windowSeconds * 1000);
    list.push({ t: now, target: targetId });
    rec[kind] = list;
    nukeLog.set(executorId, rec);
    if (!N.limits[kind] || list.length < N.limits[kind]) return;
    frozen.add(executorId);
    setTimeout(() => frozen.delete(executorId), 30 * 6e4);
    await punishNuker(guild, executorId, kind, list).catch((e) => console.error('[anti-nuke]', e));
  }
  async function punishNuker(guild, id, kind, list) {
    const member = await guild.members.fetch(id).catch(() => null);
    const done = [];
    const why = `Anti-nuke: ${list.length} ${NUKE_WORDS[kind]} in ${N.windowSeconds}s`;
    if (member && member.user.bot) {
      try { await member.kick(why); done.push('Kicked the bot'); } catch (e) { done.push(`Couldn't kick the bot: ${e.message}`); }
    } else if (member) {
      const removable = member.roles.cache.filter((r) => r.editable && !r.managed && r.id !== guild.id);
      try { await member.roles.remove(removable, why); done.push(`Removed ${removable.size} role(s)`); } catch (e) { done.push(`Couldn't remove roles: ${e.message}`); }
      if (member.moderatable) { try { await member.timeout(7 * 864e5, why); done.push('Timed out for 7 days'); } catch { /* */ } }
      const left = member.roles.cache.filter((r) => !r.editable && !r.managed && r.id !== guild.id && !removable.has(r.id));
      if (left.size) done.push(`⚠️ These roles are above the bot and couldn't be removed: ${left.map((r) => r.name).join(', ')}`);
    }
    if (kind === 'ban' && N.undoBans) {
      let n = 0;
      for (const x of list) { if (x.target && (await guild.bans.remove(x.target, 'Anti-nuke: undoing mass ban').then(() => true).catch(() => false))) n++; }
      done.push(`Unbanned ${n} member(s) they banned`);
    }
    const pings = (M.alertRoleIds || []).filter(real);
    const e = new EmbedBuilder().setTitle('🚨 Anti-Nuke Triggered').setColor(0x992d22)
      .setDescription(`<@${id}> (${member ? member.user.tag : id}) did **${list.length} ${NUKE_WORDS[kind]}** in ${N.windowSeconds} seconds.\n\n**Action taken:**\n${done.map((x) => `• ${x}`).join('\n')}\n\nCheck the audit log. To give their roles back, an HR has to re-add them by hand.`)
      .setTimestamp();
    const payload = { content: pings.map((r) => `<@&${r}>`).join(' ') || null, embeds: [e], allowedMentions: { roles: pings } };
    await logTo(M.logChannelId, payload);
    if (real(config.priorityAlertChannelId) && config.priorityAlertChannelId !== M.logChannelId) await logTo(config.priorityAlertChannelId, payload);
    const owner = await guild.fetchOwner().catch(() => null);
    if (owner) owner.send({ embeds: [e] }).catch(() => {});
  }
  // who did it, from the audit log (needs View Audit Log)
  async function executorOf(guild, type, targetId) {
    const logs = await guild.fetchAuditLogs({ type, limit: 5 }).catch(() => null);
    const entry = logs && logs.entries.find((x) => (!targetId || (x.target && x.target.id === targetId)) && Date.now() - x.createdTimestamp < 15000);
    return entry || null;
  }
  client.on(Events.ChannelDelete, async (ch) => {
    if (!ch.guild || ch.guild.id !== config.guildId) return;
    const entry = await executorOf(ch.guild, AuditLogEvent.ChannelDelete, ch.id);
    if (entry && entry.executor) await track(ch.guild, entry.executor.id, 'channelDelete', ch.id);
  });
  client.on(Events.GuildRoleDelete, async (role) => {
    if (role.guild.id !== config.guildId) return;
    const entry = await executorOf(role.guild, AuditLogEvent.RoleDelete, role.id);
    if (entry && entry.executor) await track(role.guild, entry.executor.id, 'roleDelete', role.id);
  });

  // ---------------------------------------------------------------------------------------------
  // SERVER LOGS
  // ---------------------------------------------------------------------------------------------
  client.on(Events.GuildMemberAdd, (m) => onJoin(m).catch((e) => console.warn('[mod] join', e.message)));
  client.on(Events.GuildMemberRemove, async (m) => {
    if (m.guild.id !== config.guildId) return;
    const kick = await executorOf(m.guild, AuditLogEvent.MemberKick, m.id);
    if (kick && kick.executor) await track(m.guild, kick.executor.id, 'kick', m.id);
    await logTo(M.serverLogChannelId, { embeds: [new EmbedBuilder().setTitle('Member Left').setColor(0xe74c3c).setThumbnail(m.user.displayAvatarURL())
      .setDescription(`<@${m.id}> (${m.user.tag})${m.joinedTimestamp ? `\nJoined ${ts(m.joinedTimestamp)}` : ''}`)
      .setFooter({ text: `ID ${m.id}` }).setTimestamp()] });
  });
  client.on(Events.MessageDelete, async (msg) => {
    if (!msg.guild || msg.guild.id !== config.guildId || !msg.author || msg.author.bot || msg.channelId === M.serverLogChannelId) return;
    await logTo(M.serverLogChannelId, { embeds: [new EmbedBuilder().setTitle('Message Deleted').setColor(0xe74c3c)
      .setDescription(`**Author:** <@${msg.author.id}> (${msg.author.tag})\n**Channel:** <#${msg.channelId}>\n\n${(msg.content || '(no text)').slice(0, 3500)}`)
      .setFooter({ text: `Message ${msg.id}` }).setTimestamp()] });
  });
  client.on(Events.MessageUpdate, async (before, after) => {
    if (!after.guild || after.guild.id !== config.guildId || !after.author || after.author.bot || before.content === after.content || !before.content) return;
    await logTo(M.serverLogChannelId, { embeds: [new EmbedBuilder().setTitle('Message Edited').setColor(0xf1c40f)
      .setDescription(`**Author:** <@${after.author.id}>\n**Channel:** <#${after.channelId}> • [Jump](${after.url})`)
      .addFields({ name: 'Before', value: before.content.slice(0, 1024) }, { name: 'After', value: (after.content || '(no text)').slice(0, 1024) })
      .setTimestamp()] });
  });
  client.on(Events.GuildMemberUpdate, async (before, after) => {
    if (after.guild.id !== config.guildId) return;
    const lines = [];
    if (before.nickname !== after.nickname) lines.push(`**Nickname:** ${before.nickname || '(none)'} → ${after.nickname || '(none)'}`);
    const added = after.roles.cache.filter((r) => !before.roles.cache.has(r.id));
    const removed = before.roles.cache.filter((r) => !after.roles.cache.has(r.id));
    if (added.size) lines.push(`**Roles added:** ${added.map((r) => `<@&${r.id}>`).join(' ')}`);
    if (removed.size) lines.push(`**Roles removed:** ${removed.map((r) => `<@&${r.id}>`).join(' ')}`);
    if (!lines.length) return;
    // who did it (needs View Audit Log)
    let by = '';
    if (added.size || removed.size) {
      const logs = await after.guild.fetchAuditLogs({ type: AuditLogEvent.MemberRoleUpdate, limit: 3 }).catch(() => null);
      const entry = logs && logs.entries.find((e) => e.target && e.target.id === after.id && Date.now() - e.createdTimestamp < 10000);
      if (entry && entry.executor) by = `\n**By:** <@${entry.executor.id}>`;
    }
    await logTo(M.serverLogChannelId, { embeds: [new EmbedBuilder().setTitle('Member Updated').setColor(0x3498db)
      .setDescription(`<@${after.id}> (${after.user.tag})\n${lines.join('\n')}${by}`).setTimestamp()] });
  });
  // bans / unbans done outside the bot (right-click > Ban) still get logged
  client.on(Events.GuildBanAdd, async (ban) => {
    if (ban.guild.id !== config.guildId) return;
    if (data.cases.slice(-20).some((c) => c.userId === ban.user.id && (c.type === 'ban' || c.type === 'tempban') && Date.now() - c.at < 15000)) return;
    const logs = await ban.guild.fetchAuditLogs({ type: AuditLogEvent.MemberBanAdd, limit: 3 }).catch(() => null);
    const entry = logs && logs.entries.find((e) => e.target && e.target.id === ban.user.id);
    const mod = entry && entry.executor ? entry.executor : client.user;
    if (mod.id !== client.user.id) await track(ban.guild, mod.id, 'ban', ban.user.id);
    if (mod.id === client.user.id) return;
    const c = addCase('ban', ban.user, mod, (entry && entry.reason) || 'Banned manually (no reason)');
    await logTo(M.logChannelId, { embeds: [caseEmbed(c)] });
  });

  // temp bans run out
  setInterval(async () => {
    const due = data.tempbans.filter((t) => t.until <= Date.now());
    if (!due.length) return;
    const guild = client.guilds.cache.get(config.guildId);
    if (!guild) return;
    for (const t of due) {
      try {
        await guild.bans.remove(t.userId, `Temp ban (case #${t.caseId}) ended`);
        await logTo(M.logChannelId, { embeds: [new EmbedBuilder().setTitle('Temp Ban Ended').setColor(0x2ecc71)
          .setDescription(`<@${t.userId}> was unbanned automatically (case #${t.caseId}).`).setTimestamp()] });
      } catch { /* already unbanned */ }
    }
    data.tempbans = data.tempbans.filter((t) => t.until > Date.now());
    save();
  }, 60 * 1000);

  return { commands, handles: (name) => NAMES.has(name), handle, onMessage, can, levelOf, helpEmbed, cases: () => data.cases, lockedDown: () => !!data.lockdown };
};
