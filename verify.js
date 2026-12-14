// Welcome messages + verification. New people only see the Welcome category until they press Verify.
// Verify checks which Roblox account they linked with Bloxlink (they prove it's theirs there), gives the Verified role and
// sets their Roblox name as their name here. Needs the Railway variable BLOXLINK_KEY. "roblox": false = just a button.
// /channels build makes the role, locks the other channels to it and posts the panel (channels.js calls ensureRole + post).
// The texts are in config.json under "welcome" and "verify". {server}, {rules} and {verify} are filled in.
const fs = require('fs');
const path = require('path');
const {
  PermissionFlagsBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, AttachmentBuilder,
  ContainerBuilder, TextDisplayBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder, escapeMarkdown,
} = require('discord.js');

const P = PermissionFlagsBits;
// anyone can press the button, so a role that can do any of this is never handed out
const POWER = P.Administrator | P.ManageGuild | P.ManageRoles | P.ManageChannels | P.ManageMessages | P.ManageWebhooks | P.ManageNicknames
  | P.ManageThreads | P.KickMembers | P.BanMembers | P.ModerateMembers | P.MentionEveryone | P.ViewAuditLog | P.MuteMembers | P.DeafenMembers | P.MoveMembers;
const LINK = 'https://blox.link/verify';
const PER_DAY = 12; // checks per person a day (Bloxlink only allows so many for the whole server)
const plain = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

module.exports = function setupVerify(config, setup) {
  const W = Object.assign({ enabled: true, text: '' }, config.welcome);
  const V = Object.assign({ title: 'Verify to get in', text: '', button: 'Verify', role: 'Verified', banner: '', roblox: true, nickname: '{username}' }, config.verify);
  const saved = () => (setup.saved().verify ??= { roleId: '', channelId: '', messageId: '' });
  const placeOf = (name) => (setup.saved().layout || {})[name] || '';
  const fill = (s) => String(s).replaceAll('{server}', config.serverName)
    .replaceAll('{rules}', placeOf('📜-rules') ? `<#${placeOf('📜-rules')}>` : 'the rules').replaceAll('{verify}', placeOf('✅-verify') ? `<#${placeOf('✅-verify')}>` : 'the verify channel');
  const safe = (role) => !role.managed && !(config.staffRoleIds || []).includes(role.id) && (role.permissions.bitfield & POWER) === 0n;

  const findRole = (guild) => guild.roles.cache.get(saved().roleId)
    || guild.roles.cache.find((r) => !r.managed && r.id !== guild.id && plain(r.name) === plain(V.role)) || null;

  async function ensureRole(guild) {
    let role = findRole(guild);
    if (role && !safe(role)) throw new Error(`Your ${role.name} role is a staff role or has mod permissions, and everyone would get it. Turn those permissions off first.`);
    if (role && !role.editable) throw new Error(`Drag my role above ${role.name} in Server Settings > Roles first.`);
    if (!role) role = await guild.roles.create({ name: V.role, permissions: [], mentionable: false, hoist: false, reason: 'Verification' });
    saved().roleId = role.id;
    setup.save();
    return role;
  }
  // other bots can't press a button, so they get the role from here
  async function letBotsIn(guild) {
    const role = findRole(guild);
    let after;
    for (let page = 0; page < 10; page++) {
      const members = await guild.members.list({ limit: 1000, after });
      for (const m of members.values()) {
        if (m.user.bot && m.id !== guild.members.me.id && !m.roles.cache.has(role.id)) await m.roles.add(role, 'Verification: bots').catch((e) => console.warn('[verify] bot', m.user.tag, e.message));
      }
      if (members.size < 1000) return;
      after = members.lastKey();
    }
  }

  // ---------------------------------------------------------------------------------------------
  // THE ROBLOX ACCOUNT
  // ---------------------------------------------------------------------------------------------
  const key = () => String(process.env.BLOXLINK_KEY || '').trim();
  async function ask(url, headers) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    return { status: res.status, body: (await res.json().catch(() => null)) || {} };
  }
  // { id, name, display } or { problem }: key = the key is missing or wrong, link = no Roblox account linked, busy, down
  async function robloxOf(userId) {
    if (!key()) return { problem: 'key' };
    try {
      const a = await ask(`https://api.blox.link/v4/public/guilds/${config.guildId}/discord-to-roblox/${userId}`, { Authorization: key() });
      const id = String(a.body.robloxID || '');
      if (!/^\d+$/.test(id)) {
        const why = String(a.body.error || '');
        if (/user.*not found/i.test(why)) return { problem: 'link' };
        console.warn('[verify] Bloxlink said', a.status, why.slice(0, 200));
        if (a.status === 429) return { problem: 'busy' };
        if (a.status >= 500) return { problem: 'down' };
        return { problem: a.status === 401 || a.status === 403 || /key|guild|server/i.test(why) ? 'key' : 'link' };
      }
      const b = await ask(`https://users.roblox.com/v1/users/${id}`);
      if (b.body.name) return { id, name: String(b.body.name), display: String(b.body.displayName || b.body.name) };
      console.warn('[verify] Roblox said', b.status);
    } catch (e) { console.warn('[verify] lookup', e.message); }
    return { problem: 'down' };
  }
  // what the owner has to do before people can verify ('' = nothing). Asked before the channels get locked
  async function trouble(guild) {
    if (!V.roblox || (await robloxOf(guild.ownerId)).problem !== 'key') return '';
    return [
      key() ? '**Bloxlink didn\'t accept the key for this server.** Check these steps:' : '**One thing first: Verify needs Bloxlink to check people\'s Roblox accounts.**',
      '1. Add the Bloxlink bot to this server: <https://blox.link>',
      '2. Open <https://blox.link/dashboard/user/developer>, sign in with Discord, add this server and copy its API key.',
      '3. In Railway, open this bot > Variables > add `BLOXLINK_KEY` and paste the key there. Don\'t post it anywhere else.',
      '',
      'Wait a minute for the bot to restart, then run `/channels build` again. Nothing was changed.',
    ].join('\n');
  }
  // { changed } or { note } with what went wrong
  async function setName(member, who) {
    const name = V.nickname.replaceAll('{username}', who.name).replaceAll('{display}', who.display).slice(0, 32);
    if (member.nickname === name) return {};
    if (member.id === member.guild.ownerId) return { note: 'Discord doesn\'t let bots change the server owner\'s name, so set yours yourself.' };
    try { await member.setNickname(name, 'Their Roblox name'); return { changed: true }; } catch (e) {
      console.warn('[verify] name', e.message);
      return { note: 'I couldn\'t change your name here because your role is above mine.' };
    }
  }
  const PROBLEMS = {
    key: 'Verifying isn\'t available right now. Please tell the server owner.',
    busy: 'Too many people are verifying right now. Please try again a little later.',
    down: 'I couldn\'t check your Roblox account just now. Please try again in a few minutes.',
  };
  const howToLink = () => ({
    embeds: [new EmbedBuilder().setColor(config.brandColor).setTitle('Link your Roblox account first')
      .setDescription('1. Press **Link my Roblox** and sign in with this Discord account.\n2. Link the Roblox account you play on.\n3. Come back here and press **Check again**.')],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setLabel('Link my Roblox').setURL(LINK).setStyle(ButtonStyle.Link),
      new ButtonBuilder().setCustomId('verify:go').setLabel('Check again').setEmoji('✅').setStyle(ButtonStyle.Success),
    )],
  });
  const tries = new Map(); // user id -> when they checked
  function allowed(userId) {
    const recent = (tries.get(userId) || []).filter((at) => Date.now() - at < 864e5);
    if (recent.length >= PER_DAY) return false;
    if (tries.size > 5000) tries.clear();
    tries.set(userId, [...recent, Date.now()]);
    return true;
  }

  function panel() {
    const file = V.banner ? path.join(__dirname, path.basename(V.banner)) : '';
    const hasBanner = !!file && fs.existsSync(file);
    const box = new ContainerBuilder().setAccentColor(config.brandColor);
    if (hasBanner) box.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(`attachment://${path.basename(file)}`)));
    box.addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${V.title}\n${fill(V.text)}`));
    box.addActionRowComponents(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('verify:go').setLabel(V.button).setEmoji('✅').setStyle(ButtonStyle.Success)));
    return { flags: MessageFlags.IsComponentsV2, components: [box], files: hasBanner ? [new AttachmentBuilder(file)] : [], allowedMentions: { parse: [] } };
  }
  // one panel only: updated if it's still there, else posted again
  async function post(channel) {
    const s = saved();
    const before = s.messageId && s.channelId === channel.id ? await channel.messages.fetch(s.messageId).catch(() => null) : null;
    const message = before ? await before.edit({ ...panel(), attachments: [] }) : await channel.send(panel());
    s.channelId = channel.id;
    s.messageId = message.id;
    setup.save();
  }

  const handles = (i) => i.isButton() && i.customId === 'verify:go';
  async function handle(i, lockedDown) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const role = findRole(i.guild);
    if (!role || !safe(role)) return i.editReply({ content: 'Verifying isn\'t available right now. Please tell the server owner.' });
    const isIn = i.member.roles.cache.has(role.id);
    if (isIn && !V.roblox) return i.editReply({ content: 'You\'re already verified.' });
    if (lockedDown && !isIn) return i.editReply({ content: 'The server is locked for a moment. Please try again a little later.' });
    let who = null;
    if (V.roblox) {
      if (!allowed(i.user.id)) return i.editReply({ content: 'That\'s a lot of tries for one day. Please try again tomorrow, or open a ticket if you\'re stuck.' });
      who = await robloxOf(i.user.id);
      if (who.problem) return i.editReply(who.problem === 'link' ? howToLink() : { content: PROBLEMS[who.problem] });
    }
    if (!isIn) try { await i.member.roles.add(role, 'Pressed Verify'); } catch (e) {
      console.warn('[verify]', e.message);
      return i.editReply({ content: 'I couldn\'t give you the role. Please tell the server owner that my role has to be above it.' });
    }
    const lines = [];
    if (who) {
      const profile = `**[${escapeMarkdown(who.name)}](https://www.roblox.com/users/${who.id}/profile)**`;
      lines.push(`Your Roblox account is ${profile}.`);
      const { note, changed } = await setName(i.member, who);
      if (note) lines.push(note);
      const log = i.guild.channels.cache.get(setup.saved().channels.serverLogs);
      if (log && (!isIn || changed)) {
        await log.send({ allowedMentions: { parse: [] }, embeds: [new EmbedBuilder().setTitle('Member Verified').setColor(0x2ecc71)
          .setDescription(`<@${i.user.id}> (${i.user.tag})\nRoblox: ${profile}`).setFooter({ text: `Roblox ID ${who.id}` }).setTimestamp()] }).catch((e) => console.warn('[verify] log', e.message));
      }
    }
    if (isIn) return i.editReply({ embeds: [new EmbedBuilder().setColor(0x2ecc71).setTitle('You\'re verified').setDescription(lines.join('\n'))] });
    const next = [['💬-general', 'Say hi in'], ['🔔-get-roles', 'Pick what you get pinged for in']].filter(([n]) => i.guild.channels.cache.has(placeOf(n))).map(([n, t]) => `${t} <#${placeOf(n)}>`);
    return i.editReply({ embeds: [new EmbedBuilder().setColor(0x2ecc71).setTitle('You\'re in!').setDescription([`Welcome to **${config.serverName}**. You can see the whole server now.`, ...lines, ...next].join('\n'))] });
  }

  async function onJoin(member, lockedDown) {
    if (!config.ready || member.guild.id !== config.guildId) return;
    if (member.user.bot) { // a bot someone with permission just added
      const role = saved().roleId && findRole(member.guild);
      if (role && safe(role)) await member.roles.add(role, 'Verification: bots');
      return;
    }
    const channel = member.guild.channels.cache.get(placeOf('👋-welcome'));
    if (!W.enabled || !channel || lockedDown) return;
    await channel.send({
      content: `<@${member.id}>`, allowedMentions: { users: [member.id] },
      embeds: [new EmbedBuilder().setColor(config.brandColor).setTitle(`Welcome to ${config.serverName}!`).setDescription(fill(W.text))
        .setThumbnail(member.user.displayAvatarURL({ size: 256 })).setFooter({ text: `Member #${member.guild.memberCount}` })],
    });
  }

  return { trouble, findRole, ensureRole, letBotsIn, post, handles, handle, onJoin };
};
