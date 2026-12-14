// /setupgiveroles (server owner only): makes the ping roles and posts the "Get your roles" panel in the channel you type it in.
// The roles, texts and emojis are in config.json under "giveRoles". Change them there and run the command again: the panel is
// updated (or moved, if you type it in another channel) and only roles that don't exist yet are made.
// Anyone can press the buttons, so a role is only handed out if it gives nothing beyond what everyone has already.
const fs = require('fs');
const path = require('path');
const {
  SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, AttachmentBuilder,
  ContainerBuilder, SectionBuilder, TextDisplayBuilder, SeparatorBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder,
} = require('discord.js');

const EPHEMERAL = MessageFlags.Ephemeral;
const P = PermissionFlagsBits;
const MAX = 9; // what fits in one panel
const plain = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

module.exports = function setupGiveRoles(config, setup) {
  const G = Object.assign({ title: 'Get your roles', text: 'Pick what you want to get pinged for.', banner: '', roles: [] }, config.giveRoles);
  const list = G.roles.slice(0, MAX);
  const command = new SlashCommandBuilder().setName('setupgiveroles').setDescription('Owner only: make the ping roles and post the "Get your roles" panel in this channel')
    .setDefaultMemberPermissions(P.Administrator).setDMPermission(false);

  const saved = () => (setup.saved().giveRoles ??= { roles: {}, channelId: '', messageId: '' });
  const harmless = (guild, role) => !role.managed && role.id !== guild.id && !(config.staffRoleIds || []).includes(role.id)
    && (role.permissions.bitfield & ~guild.roles.everyone.permissions.bitfield) === 0n;
  const roleOf = (guild, def) => guild.roles.cache.get(saved().roles[def.id]) || null;

  // ---------------------------------------------------------------------------------------------
  // THE PANEL
  // ---------------------------------------------------------------------------------------------
  function panel() {
    const file = G.banner ? path.join(__dirname, path.basename(G.banner)) : '';
    const hasBanner = !!file && fs.existsSync(file);
    const box = new ContainerBuilder().setAccentColor(config.brandColor);
    if (hasBanner) box.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(`attachment://${path.basename(file)}`)));
    box.addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${G.title}\n${G.text}`));
    box.addSeparatorComponents(new SeparatorBuilder());
    for (const def of list) {
      box.addSectionComponents(new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`${def.emoji} **${def.name}**\n-# ${def.text}`))
        .setButtonAccessory(new ButtonBuilder().setCustomId(`giveroles:one:${def.id}`).setLabel('Get').setStyle(ButtonStyle.Secondary)));
    }
    box.addSeparatorComponents(new SeparatorBuilder());
    box.addActionRowComponents(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('giveroles:all').setLabel('Get all').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('giveroles:mine').setLabel('My roles').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('giveroles:none').setLabel('Remove all').setStyle(ButtonStyle.Secondary),
    ));
    return { flags: MessageFlags.IsComponentsV2, components: [box], files: hasBanner ? [new AttachmentBuilder(file)] : [], allowedMentions: { parse: [] } };
  }

  // ---------------------------------------------------------------------------------------------
  // /setupgiveroles
  // ---------------------------------------------------------------------------------------------
  async function build(i) {
    const { guild, channel } = i;
    if (!list.length) return i.editReply({ content: 'There are no roles under "giveRoles" in config.json.' });
    const me = guild.members.me;
    const can = channel && channel.permissionsFor(me);
    if (!can || !can.has([P.ViewChannel, P.SendMessages, P.AttachFiles])) return i.editReply({ content: 'I can\'t post in this channel. Let my role see it, send messages and attach files here, then try again.' });
    if (!me.permissions.has(P.ManageRoles)) return i.editReply({ content: 'I need the **Manage Roles** permission. Turn it on for my role in Server Settings > Roles.' });
    await guild.roles.fetch();

    // look at everything first, so nothing is made if one of them is a problem
    const found = new Map();
    for (const def of list) {
      const role = roleOf(guild, def) || guild.roles.cache.find((r) => !r.managed && r.id !== guild.id && plain(r.name) === plain(def.name)) || null;
      if (!role) continue;
      if (!harmless(guild, role)) return i.editReply({ content: `**${role.name}** has extra permissions (or is a staff role), so I won't hand it out to everyone. Turn its permissions off or rename it, then try again.` });
      if (!role.editable) return i.editReply({ content: `Drag my role **above** <@&${role.id}> in Server Settings > Roles, then try again. I can only give roles that are below mine.`, allowedMentions: { parse: [] } });
      found.set(def.id, role);
    }
    const made = [];
    const s = saved();
    for (const def of list) {
      let role = found.get(def.id);
      if (!role) {
        role = await guild.roles.create({ name: def.name, permissions: [], mentionable: false, hoist: false, reason: 'Bot /setupgiveroles' });
        made.push(role.id);
      }
      s.roles[def.id] = role.id;
      setup.save(); // kept as we go, so a second try never doubles anything
    }

    // one panel only: updated in place here, or moved here from where it was
    const before = s.messageId ? await (async () => {
      const ch = guild.channels.cache.get(s.channelId);
      return ch && ch.messages ? ch.messages.fetch(s.messageId).catch(() => null) : null;
    })() : null;
    let post = null;
    const here = before && before.channelId === channel.id;
    if (here) post = await before.edit({ ...panel(), attachments: [] }).catch((e) => { console.warn('[giveroles] edit', e.message); return null; });
    if (!post) {
      post = await channel.send(panel());
      if (before) await before.delete().catch(() => {});
    }
    s.channelId = channel.id;
    s.messageId = post.id;
    setup.save();

    const notes = [made.length ? `Made ${made.map((id) => `<@&${id}>`).join(' ')}` : 'You already had all the roles, so I used those.'];
    const better = guild.channels.cache.get((setup.saved().layout || {})['🔔-get-roles']);
    if (better && better.id !== channel.id) notes.push(`Everyone might not look here. To move it, type \`/setupgiveroles\` in <#${better.id}>.`);
    notes.push('To ping people, type @ and the role name in your post.');
    return i.editReply({ content: '', allowedMentions: { parse: [] }, embeds: [new EmbedBuilder().setColor(0x2ecc71).setTitle(here && before ? 'Panel updated' : 'Panel posted').setDescription(notes.join('\n'))] });
  }

  // ---------------------------------------------------------------------------------------------
  // THE BUTTONS (only the person who pressed sees the answer)
  // ---------------------------------------------------------------------------------------------
  const working = new Set();
  async function press(i) {
    const { guild, member } = i;
    const [, what, id] = i.customId.split(':');
    if (working.has(i.user.id)) return i.reply({ content: 'One second, still doing the last one.', flags: EPHEMERAL });
    working.add(i.user.id);
    try {
      await i.deferReply({ flags: EPHEMERAL });
      const ready = list.map((def) => ({ def, role: roleOf(guild, def) })).filter((x) => x.role && harmless(guild, x.role));
      const have = new Set(member.roles.cache.keys());
      let title = 'Your roles';
      let color = config.brandColor;
      if (what === 'one') {
        const x = ready.find((r) => r.def.id === id);
        if (!x) return await i.editReply({ content: 'That role isn\'t available right now. The server owner can fix it with `/setupgiveroles`.' });
        if (have.has(x.role.id)) {
          await member.roles.remove(x.role, 'Get your roles panel'); have.delete(x.role.id);
          title = `Removed ${x.def.name}`; color = 0x95a5a6;
        } else {
          await member.roles.add(x.role, 'Get your roles panel'); have.add(x.role.id);
          title = `You got ${x.def.name}`; color = 0x2ecc71;
        }
      } else if (what === 'all' || what === 'none') {
        const change = ready.filter((x) => have.has(x.role.id) === (what === 'none')).map((x) => x.role.id);
        for (const r of change) if (what === 'all') have.add(r); else have.delete(r);
        if (change.length) await member.roles.set([...have].filter((r) => r !== guild.id), 'Get your roles panel'); // all in one go, other roles stay
        title = what === 'all' ? 'You got every role' : 'Removed all of them';
        color = what === 'all' ? 0x2ecc71 : 0x95a5a6;
      }
      const lines = ready.map((x) => `${have.has(x.role.id) ? '✅' : '▫️'} ${x.def.name}`);
      return await i.editReply({ embeds: [new EmbedBuilder().setColor(color).setTitle(title).setDescription(lines.join('\n') || 'There are no roles to pick right now.')
        .setFooter({ text: 'Press a button again to turn it off.' })] });
    } catch (e) {
      console.warn('[giveroles]', e.message);
      const text = e.status === 403 ? 'I\'m not allowed to change your roles. Tell the server owner my role has to be above the ping roles.' : 'That didn\'t work. Try again in a moment.';
      return await i.editReply({ content: text }).catch(() => {});
    } finally { working.delete(i.user.id); }
  }

  const handles = (i) => (i.isChatInputCommand() && i.commandName === 'setupgiveroles') || (i.isButton() && i.customId.startsWith('giveroles:'));
  async function handle(i) {
    if (i.isButton()) return press(i);
    if (i.user.id !== i.guild.ownerId) return i.reply({ content: 'Only the server owner can use this.', flags: EPHEMERAL });
    await i.deferReply({ flags: EPHEMERAL });
    try { return await build(i); } catch (e) {
      console.error('[giveroles] failed:', e);
      return i.editReply({ content: `Something stopped me: ${String(e.message).slice(0, 200)}\nFix that and run it again. It won't make anything twice.` });
    }
  }

  return { command: command.toJSON(), handles, handle };
};
