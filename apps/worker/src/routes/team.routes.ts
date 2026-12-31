import { Hono } from 'hono';
import { html } from 'hono/html';
import { createTeamSchema, inviteTeamMemberSchema } from 'shared';
import { getTeam, createTeam, getTeamMembers, createInvite, acceptInvite, removeMember } from '../services/team.service';
import { getUserById } from '../services/auth.service';
import { authMiddleware } from '../middleware/auth';
import { mailRouteLimits } from '../middleware/rate-limit';
import { INVITES_PER_TEAM, mailFailed, noMailToday, take, tooMany } from '../lib/limits';
import { sendEmail } from '../lib/resend';
import type { Env } from '../env';

type TeamEnv = {
  Bindings: Env;
  Variables: { userId: string; userEmail: string };
};

const teams = new Hono<TeamEnv>();

teams.use('/invite', ...mailRouteLimits);

/**
 * A team name as a stranger may read it in a mail from us: no link, no phone number (5 digits or more, however they
 * are spaced), no long text. Empty when nothing is left of it.
 */
function harmlessTeamName(name: string): string {
  const clean = name.normalize('NFC')
    .replace(/[^\p{L}0-9 &'-]+/gu, ' ')
    .replace(/[0-9](?:[^\p{L}0-9]*[0-9]){4,}/gu, ' ')
    .replace(/ +/g, ' ')
    .trim();
  return /[\p{L}0-9]/u.test(clean) ? [...clean].slice(0, 40).join('').trim() : '';
}

teams.get('/', authMiddleware, async (c) => {
  const userId = c.get('userId');
  const team = await getTeam(c.env, userId);
  if (!team) return c.json(null);
  const members = await getTeamMembers(c.env, team.id);
  return c.json({ ...team, members });
});

teams.post('/', authMiddleware, async (c) => {
  const body = await c.req.json();
  const parsed = createTeamSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: parsed.error.issues[0].message }, 400);

  try {
    const userId = c.get('userId');
    const team = await createTeam(c.env, userId, parsed.data.name);
    return c.json(team, 201);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Oluşturulamadı';
    return c.json({ error: message }, 400);
  }
});

teams.post('/invite', authMiddleware, async (c) => {
  const body = await c.req.json();
  const parsed = inviteTeamMemberSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: parsed.error.issues[0].message }, 400);

  const userId = c.get('userId');
  const team = await getTeam(c.env, userId);
  if (!team) return c.json({ error: 'Ekip bulunamadı' }, 404);

  const user = await getUserById(c.env, userId);
  if (user?.email_verified !== 1) {
    return c.json({
      error: 'Davet göndermek için önce email adresinizi doğrulayın',
      error_en: 'Verify your email address before you send invites',
    }, 403);
  }

  const { allowed, retryAfter } = await take(c.env.DB, `invite:${team.id}`, INVITES_PER_TEAM);
  if (!allowed) {
    return tooMany(
      c,
      retryAfter,
      'Bugünkü davet sınırına ulaştınız. Lütfen yarın tekrar deneyin.',
      'You have reached the invite limit for today. Please try again tomorrow.',
    );
  }

  const token = await createInvite(c.env, team.id, parsed.data.email, parsed.data.role);
  const inviteUrl = `${c.env.FRONTEND_URL}/team-invite?token=${token}`;

  const teamName = harmlessTeamName(team.name);
  const mail = await sendEmail({
    kind: 'invite',
    to: parsed.data.email,
    subject: 'LiveDetector - Ekip daveti',
    html: String(html`<div style="font-family:sans-serif;max-width:600px;margin:0 auto;">
      <h2 style="color:#7c3aed;">Ekip Daveti</h2>
      <p>${teamName ? `${teamName} ekibine` : 'Bir ekibe'} davet edildiniz.</p>
      <a href="${inviteUrl}" style="display:inline-block;background:#7c3aed;color:white;padding:12px 32px;border-radius:8px;text-decoration:none;font-weight:600;margin:16px 0;">Daveti Kabul Et</a>
      <p style="color:#6b7280;font-size:12px;">LiveDetector</p>
    </div>`),
  }, '', c.env);
  if (mail === 'refused') return noMailToday(c);
  if (mail === 'failed') return mailFailed(c);

  return c.json({ success: true });
});

teams.post('/accept-invite', authMiddleware, async (c) => {
  const { token } = await c.req.json<{ token?: string }>();
  if (!token) return c.json({ error: 'Token gerekli' }, 400);

  const userId = c.get('userId');
  const success = await acceptInvite(c.env, token, userId);
  if (!success) return c.json({ error: 'Geçersiz davet' }, 400);
  return c.json({ success: true });
});

teams.delete('/members/:memberId', authMiddleware, async (c) => {
  const userId = c.get('userId');
  const memberId = c.req.param('memberId');
  const team = await getTeam(c.env, userId);
  if (!team) return c.json({ error: 'Ekip bulunamadı' }, 404);

  const success = await removeMember(c.env, team.id, memberId);
  if (!success) return c.json({ error: 'Üye kaldırılamadı' }, 400);
  return c.json({ success: true });
});

export { teams as teamRoutes };
