// /setup (server owner only): finds or makes the staff roles and the ticket / log channels, and remembers them.
// Run it again any time to swap a role or channel: /setup admin:@SomeRole
// It shows what it will do first and only starts after you press "Set it up". It never deletes anything.
// Saved in setup.json next to tickets.json. Nothing has to be typed into config.json.
const fs = require('fs');
const path = require('path');
const {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags,
} = require('discord.js');

const EPHEMERAL = MessageFlags.Ephemeral;
const P = PermissionFlagsBits;

// lowest -> highest (the same rank names moderation.js uses). "also" = other names the role may already have
const ROLES = [
  { key: 'staff', option: 'staff', name: 'Staff Team', also: ['staff', 'staffmember'], about: 'Everyone on staff (pinged for new tickets)' },
  { key: 'trialMod', option: 'trial_mod', name: 'Trial Mod', also: [] },
  { key: 'mod', option: 'mod', name: 'Mod', also: [] },
  { key: 'admin', option: 'admin', name: 'Admin', also: [] },
  { key: 'manager', option: 'manager', name: 'Manager', also: ['management'] },
  { key: 'founder', option: 'founder', name: 'Founder', also: ['owner'] },
];
const RANKS = ROLES.slice(1).map((r) => r.key);
const HR_FROM = 'manager'; // HR = this rank and everyone above it

// who can see it: "hr", "staff" or "everyone"
const CHANNELS = [
  { key: 'ticketCategory', option: 'ticket_category', name: 'Tickets', type: ChannelType.GuildCategory, who: 'none', also: [], about: 'Category new tickets open in' },
  { key: 'support', option: 'support_channel', name: 'support-tickets', type: ChannelType.GuildText, who: 'everyone', also: ['opentickets', 'openaticket', 'createaticket'], about: 'Channel with the ticket menu' },
  { key: 'ticketLogs', option: 'ticket_logs', name: 'ticket-logs', type: ChannelType.GuildText, who: 'hr', also: ['ticketlog'], about: 'Closed tickets (HR only)' },
  { key: 'modLogs', option: 'mod_logs', name: 'mod-logs', type: ChannelType.GuildText, who: 'staff', also: ['modlog'], about: 'Warnings, mutes, bans, raids' },
  { key: 'serverLogs', option: 'server_logs', name: 'server-logs', type: ChannelType.GuildText, who: 'staff', also: ['serverlog'], about: 'Joins, leaves, edits, deletes' },
  { key: 'alerts', option: 'hr_alerts', name: 'hr-alerts', type: ChannelType.GuildText, who: 'hr', also: ['hralert'], about: 'Urgent tickets + weekly staff report' },
];
const LOG_CATEGORY = 'Staff Logs';

// what the bot needs to do its job (also used for the invite link)
const NEEDED = {
  'View Channels': P.ViewChannel, 'Send Messages': P.SendMessages, 'Embed Links': P.EmbedLinks, 'Attach Files': P.AttachFiles,
  'Read Message History': P.ReadMessageHistory, 'Manage Messages': P.ManageMessages, 'Manage Channels': P.ManageChannels,
  'Manage Roles': P.ManageRoles, 'Manage Nicknames': P.ManageNicknames, 'Mention Everyone': P.MentionEveryone, 'Kick Members': P.KickMembers, 'Ban Members': P.BanMembers,
  'Time out Members': P.ModerateMembers, 'View Audit Log': P.ViewAuditLog, 'Send Messages in Threads': P.SendMessagesInThreads,
  'Create Public Threads': P.CreatePublicThreads,
};
const inviteLink = (appId) => `https://discord.com/oauth2/authorize?client_id=${appId}&scope=bot+applications.commands&permissions=${Object.values(NEEDED).reduce((a, b) => a | b, 0n)}`;

const plain = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace('moderator', 'mod').replace('administrator', 'admin');
const sameName = (def, name) => [plain(def.name), ...def.also.map(plain)].includes(plain(name));

module.exports = function setupServer(config, dataDir) {
  const FILE = path.join(dataDir, 'setup.json');
  const fresh = (guildId) => ({ guildId, done: false, roles: {}, channels: {} });
  let saved = fresh('');
  try { saved = Object.assign(saved, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch { /* not set up yet */ }
  // which server is ours: SERVER_ID variable > config.json "guildId" > the one it was first added to
  config.guildId = String(process.env.SERVER_ID || config.guildId || saved.guildId || '').trim();
  if (saved.guildId !== config.guildId) saved = fresh(config.guildId); // moved to another server = set up again there
  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(saved, null, 2));
    fs.renameSync(FILE + '.tmp', FILE);
  }

  const from = (rank) => RANKS.slice(RANKS.indexOf(rank)).map((k) => saved.roles[k]).filter(Boolean);

  // puts the saved roles + channels where index.js and moderation.js look for them
  function apply() {
    const everyRank = [saved.roles.staff, ...from(RANKS[0])].filter(Boolean);
    const hr = from(HR_FROM);
    const ch = saved.channels;
    config.ready = !!saved.done;
    config.roles = config.roles || {};
    for (const k of RANKS) config.roles[k] = saved.roles[k] || '';
    config.staffRoleIds = everyRank;
    config.hrRoleIds = hr;
    config.openPings = saved.roles.staff ? [saved.roles.staff] : everyRank;
    config.priorityPings = { high: config.openPings, urgent: hr };
    config.defaultCategoryId = ch.ticketCategory || '';
    config.logChannelId = ch.ticketLogs || '';
    config.priorityAlertChannelId = ch.alerts || '';
    config.activityReportChannelId = ch.alerts || '';
    config.moderation = config.moderation || {};
    config.moderation.logChannelId = ch.modLogs || '';
    config.moderation.serverLogChannelId = ch.serverLogs || '';
    config.moderation.alertRoleIds = hr;
    // a ticket type with "minRank" is only seen by that rank and above (none of those ranks = only the owner / Administrators)
    for (const t of config.types) {
      if (!t.minRank) continue;
      t.staffRoleIds = from(t.minRank);
      t.openPings = t.staffRoleIds.slice(0, 1);
    }
  }
  apply();
  function useServer(guild) {
    config.guildId = guild.id;
    saved = fresh(guild.id);
    save();
    apply();
    console.log(`[setup] this bot now belongs to ${guild.name}`);
  }

  const command = new SlashCommandBuilder().setName('setup').setDescription('Owner only: make or pick the staff roles and channels')
    .setDefaultMemberPermissions(P.Administrator).setDMPermission(false);
  for (const r of ROLES) command.addRoleOption((o) => o.setName(r.option).setDescription(`${r.about || r.name + ' role'} - leave empty to let the bot sort it`.slice(0, 100)));
  for (const c of CHANNELS) command.addChannelOption((o) => o.setName(c.option).setDescription(`${c.about} - leave empty to let the bot sort it`.slice(0, 100)).addChannelTypes(c.type));

  // ---------------------------------------------------------------------------------------------
  // PLAN: picked in the command > saved from last time > config.json "roleIds" > one with the same name > make a new one
  // ---------------------------------------------------------------------------------------------
  function makePlan(guild, options) {
    const plan = { roles: {}, channels: {} };
    const used = new Map();
    const known = config.roleIds || {}; // rank -> role ID, so it doesn't matter what the roles are called
    for (const def of ROLES) {
      const picked = options.getRole(def.option);
      if (picked && (picked.managed || picked.id === guild.id)) return { error: `**${picked.name}** can't be a staff role. Pick a normal role.` };
      if (picked && used.has(picked.id)) return { error: `You picked **${picked.name}** for both ${used.get(picked.id)} and ${def.name}. Use a different role for each.` };
      if (picked) used.set(picked.id, def.name);
    }
    for (const def of ROLES) {
      const picked = options.getRole(def.option);
      let role = picked || null;
      if (!role) {
        role = guild.roles.cache.get(saved.roles[def.key]) || null;
        if (role && used.has(role.id)) role = null; // it was just picked for another rank
      }
      if (!role && known[def.key] && !used.has(known[def.key])) role = guild.roles.cache.get(known[def.key]) || null;
      if (!role) role = guild.roles.cache.find((r) => !r.managed && r.id !== guild.id && !used.has(r.id) && !Object.values(known).includes(r.id) && sameName(def, r.name)) || null;
      if (role) used.set(role.id, def.name);
      plan.roles[def.key] = role ? role.id : null;
    }
    const usedCh = new Set(CHANNELS.map((d) => (options.getChannel(d.option) || {}).id).filter(Boolean));
    for (const def of CHANNELS) {
      let ch = options.getChannel(def.option) || null;
      if (!ch) {
        ch = guild.channels.cache.get(saved.channels[def.key]) || null;
        if (ch && usedCh.has(ch.id)) ch = null;
      }
      if (!ch) ch = guild.channels.cache.find((c) => c.type === def.type && !usedCh.has(c.id) && sameName(def, c.name)) || null;
      if (ch) usedCh.add(ch.id);
      plan.channels[def.key] = ch ? ch.id : null;
    }
    return { plan };
  }
  const missingPerms = (guild) => {
    const me = guild.members.me;
    return Object.entries(NEEDED).filter(([, bit]) => !me.permissions.has(bit)).map(([name]) => name);
  };
  function planEmbed(guild, plan) {
    const line = (def, id, show) => (id ? `✅ ${def.name}: ${show(id)}` : `➕ ${def.name}: **new**`);
    const open = CHANNELS.filter((d) => (d.who === 'hr' || d.who === 'staff') && plan.channels[d.key])
      .map((d) => guild.channels.cache.get(plan.channels[d.key]))
      .filter((c) => c && c.permissionsFor(guild.roles.everyone).has(P.ViewChannel));
    const e = new EmbedBuilder().setColor(config.brandColor).setTitle(`${config.serverName} bot setup`)
      .setDescription('✅ = I\'ll use the one you already have\n➕ = I\'ll make it\n\nDon\'t want all these ranks? Press **Only roles I have** and the ➕ roles are skipped.\nWrong one? Press **Cancel** and run `/setup` again with the right role or channel picked. Nothing gets deleted.')
      .addFields(
        { name: 'Staff roles', value: ROLES.map((d) => line(d, plan.roles[d.key], (id) => `<@&${id}>`)).join('\n') },
        { name: 'Channels', value: CHANNELS.map((d) => line(d, plan.channels[d.key], (id) => `<#${id}>`)).join('\n') },
      );
    if (open.length) e.addFields({ name: '⚠️ Everyone can see these', value: `${open.map((c) => `<#${c.id}>`).join(' ')}\nThey hold private logs, so make them staff only.` });
    return e;
  }

  // ---------------------------------------------------------------------------------------------
  // DO IT
  // ---------------------------------------------------------------------------------------------
  async function run(guild, plan) {
    const made = [];
    const notes = [];
    const why = { reason: 'Bot /setup' };
    // highest first, so a server that makes new roles at the bottom ends up in the right order
    const newRoles = [];
    for (const def of [...ROLES].reverse()) {
      let id = plan.roles[def.key];
      if (!id && !plan.onlyMine) {
        const role = await guild.roles.create({ name: def.name, permissions: [], hoist: def.key !== 'staff', ...why });
        id = role.id;
        newRoles.push({ def, role });
        made.push(`<@&${id}>`);
      }
      saved.roles[def.key] = id || '';
      save(); // kept as we go: if something fails halfway, running /setup again carries on from here
    }
    if (newRoles.length === ROLES.length) {
      await guild.roles.setPositions(ROLES.map((def, i) => ({ role: saved.roles[def.key], position: i + 1 })))
        .catch((e) => { console.warn('[setup] role order:', e.message); notes.push('Put the new staff roles in order (Founder at the top) in Server Settings > Roles.'); });
    } else if (newRoles.length) {
      notes.push('Drag the new roles into the right order in Server Settings > Roles.');
    }

    const everyRank = [saved.roles.staff, ...from(RANKS[0])].filter(Boolean);
    const hr = from(HR_FROM);
    const me = guild.members.me.id;
    const read = [P.ViewChannel, P.ReadMessageHistory];
    const talk = [...read, P.SendMessages, P.EmbedLinks, P.AttachFiles];
    const privateTo = (who) => [
      { id: guild.id, deny: [P.ViewChannel] },
      { id: me, allow: talk },
      ...(who === 'hr' ? hr.map((id) => ({ id, allow: talk })) : []),
      ...(who === 'staff' ? everyRank.map((id) => ({ id, allow: read, deny: [P.SendMessages] })) : []),
    ];
    let logCategory = null;
    let panelChannel = null;
    for (const def of CHANNELS) {
      let id = plan.channels[def.key];
      if (!id) {
        const isLog = def.who === 'hr' || def.who === 'staff';
        if (isLog && !logCategory) {
          logCategory = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && plain(c.name) === plain(LOG_CATEGORY))
            || await guild.channels.create({ name: LOG_CATEGORY, type: ChannelType.GuildCategory, permissionOverwrites: privateTo('none'), ...why });
        }
        const ch = await guild.channels.create({
          name: def.name, type: def.type, topic: def.type === ChannelType.GuildText ? def.about : undefined,
          parent: isLog ? logCategory.id : undefined,
          permissionOverwrites: def.who === 'everyone'
            ? [{ id: guild.id, allow: read, deny: [P.SendMessages, P.CreatePublicThreads] }, { id: me, allow: talk }]
            : privateTo(def.who),
          ...why,
        });
        id = ch.id;
        made.push(`<#${id}>`);
        if (def.key === 'support') panelChannel = ch;
      }
      saved.channels[def.key] = id;
      save();
    }
    saved.done = true;
    save();
    apply();

    await guild.roles.fetch();
    const top = guild.members.me.roles.highest;
    const above = everyRank.map((id) => guild.roles.cache.get(id)).filter((r) => r && r.comparePositionTo(top) > 0);
    if (above.length) notes.unshift(`Drag my role **above** ${above.map((r) => `<@&${r.id}>`).join(' ')} in Server Settings > Roles, or I can't moderate them.`);
    return { made, notes, panelChannel };
  }

  // ---------------------------------------------------------------------------------------------
  // THE COMMAND + ITS BUTTONS
  // ---------------------------------------------------------------------------------------------
  const pending = new Map(); // owner id -> { plan, at }
  const isOwner = (i) => i.user.id === i.guild.ownerId;
  const handles = (i) => (i.isChatInputCommand() && i.commandName === 'setup') || (i.isButton() && i.customId.startsWith('setup:'));

  async function handle(i, panelMessage) {
    if (!isOwner(i)) return i.reply({ content: 'Only the server owner can use this.', flags: EPHEMERAL });
    if (i.isChatInputCommand()) {
      // Railway wipes its disk on every restart unless there is a volume, and the setup would be forgotten
      if (process.env.RAILWAY_PROJECT_ID && !process.env.RAILWAY_VOLUME_MOUNT_PATH) {
        return i.reply({ content: 'Add a **Volume** to the bot in Railway first (right-click the service > Attach volume, mount path `/data`). Without it I\'d forget everything each time I restart. Then run `/setup` again.', flags: EPHEMERAL });
      }
      const missing = missingPerms(i.guild);
      if (missing.length) {
        return i.reply({ content: `I'm missing these permissions: **${missing.join(', ')}**.\nTurn them on for my role in Server Settings > Roles, then run \`/setup\` again.`, flags: EPHEMERAL });
      }
      await i.deferReply({ flags: EPHEMERAL });
      await i.guild.roles.fetch();
      await i.guild.channels.fetch();
      const { plan, error } = makePlan(i.guild, i.options);
      if (error) return i.editReply({ content: error });
      pending.set(i.user.id, { plan, at: Date.now() });
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('setup:go').setLabel('Set it up').setStyle(ButtonStyle.Success),
      );
      const mine = Object.values(plan.roles).filter(Boolean).length;
      if (mine && mine < ROLES.length) row.addComponents(new ButtonBuilder().setCustomId('setup:mine').setLabel('Only roles I have').setStyle(ButtonStyle.Primary));
      row.addComponents(new ButtonBuilder().setCustomId('setup:cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary));
      return i.editReply({ embeds: [planEmbed(i.guild, plan)], components: [row] });
    }
    const p = pending.get(i.user.id);
    pending.delete(i.user.id);
    if (i.customId === 'setup:cancel') return i.update({ content: 'Cancelled. Nothing was changed.', embeds: [], components: [] });
    if (!p || Date.now() - p.at > 14 * 60000) return i.update({ content: 'That took too long. Run `/setup` again.', embeds: [], components: [] });
    p.plan.onlyMine = i.customId === 'setup:mine';
    await i.update({ content: 'Setting it up...', embeds: [], components: [] });
    try {
      const { made, notes, panelChannel } = await run(i.guild, p.plan);
      if (panelChannel) await panelChannel.send(panelMessage());
      else notes.push(`Type \`/panel\` in <#${saved.channels.support}> to post the ticket menu (skip this if it's already there).`);
      notes.push(saved.roles.staff ? `Give your staff their roles. Everyone on staff gets <@&${saved.roles.staff}> plus their rank.` : 'Give your staff their rank roles.');
      return await i.editReply({
        content: '', components: [], allowedMentions: { parse: [] },
        embeds: [new EmbedBuilder().setColor(0x2ecc71).setTitle('All set up')
          .setDescription(made.length ? `Made: ${made.join(' ')}`.slice(0, 3000) : 'I used the roles and channels you already had.')
          .addFields({ name: 'Left for you', value: notes.map((n) => `• ${n}`).join('\n').slice(0, 1024) })],
      });
    } catch (err) {
      console.error('[setup] failed:', err);
      return i.editReply({ content: `Something stopped me: ${String(err.message).slice(0, 200)}\nFix that and run \`/setup\` again. It carries on from where it got to and won't make anything twice.`, embeds: [], components: [] });
    }
  }

  return { command: command.toJSON(), handles, handle, inviteLink, useServer, saved: () => saved, save, from, missingPerms };
};
