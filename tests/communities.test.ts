import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import type { Admin } from '../src/admin.js';
import type { R2Storage } from '../src/r2.js';
import type {
  CommunityStatus,
  MemberCommunityRole,
  MembershipStatus,
  PlatformMemberStatus,
} from '../src/communities-repository.js';

type MemCommunity = {
  id: string; name: string; description: string; category: string;
  color: string; photo_key: string | null; read_only: boolean; status: CommunityStatus;
  created_by: string | null; updated_by: string | null;
  created_at: Date; updated_at: Date;
};
type MemProfile = {
  user_id: string; display_name: string; email: string;
  status: PlatformMemberStatus; data: Record<string, unknown>; created_at: Date;
};
type MemMember = {
  community_id: string; user_id: string; status: MembershipStatus; role: MemberCommunityRole;
  decision_reason: string; decided_by: string | null; decided_at: Date | null;
  notifications_enabled: boolean; last_read_at: Date; created_at: Date; updated_at: Date;
};
type MemMessage = {
  id: string; community_id: string; sender_user_id: string | null; sender_admin_id: string | null;
  sender_name: string; sender_role: 'admin' | 'moderator' | 'member'; body: string;
  audio_key?: string | null; audio_duration_ms?: number | null; audio_mime?: string | null;
  pinned_at?: Date | null; pinned_by?: string | null;
  created_at: Date;
};

function createCommunityFixture() {
  const admins = new Map<string, Admin>([
    ['admin-1', { user_id: 'admin-1', email: 'admin@example.invalid', name: 'Pasteur Admin', role: 'administrator', active: true, must_change_password: false }],
    ['comm-admin-1', { user_id: 'comm-admin-1', email: 'resp1@example.invalid', name: 'Resp Groupe 1', role: 'community_admin', active: true, must_change_password: false }],
    ['comm-admin-2', { user_id: 'comm-admin-2', email: 'resp2@example.invalid', name: 'Resp Groupe 2', role: 'community_admin', active: true, must_change_password: false }],
    ['animator-1', { user_id: 'animator-1', email: 'animation@example.invalid', name: 'Animation', role: 'community_animator', active: true, must_change_password: false }],
    ['editor-1', { user_id: 'editor-1', email: 'editor@example.invalid', name: 'Éditeur', role: 'breakfast_editor', active: true, must_change_password: false }],
  ]);

  const communities = new Map<string, MemCommunity>();
  const assignments: { community_id: string; admin_user_id: string; assigned_by: string | null }[] = [];
  const profiles = new Map<string, MemProfile>([
    ['mobile-1', { user_id: 'mobile-1', display_name: 'Élise M.', email: 'elise@example.invalid', status: 'active', data: { country: 'Cameroun', city: 'Douala', church: 'Koinonia Douala' }, created_at: new Date() }],
    ['mobile-2', { user_id: 'mobile-2', display_name: 'Samuel N.', email: 'samuel@example.invalid', status: 'active', data: { country: 'Cameroun', city: 'Yaoundé', church: '' }, created_at: new Date() }],
  ]);
  const members: MemMember[] = [];
  const messages: MemMessage[] = [];

  let activeAdminId = 'admin-1';
  let activeMobileId = 'mobile-1';

  const pool = {
    async transaction(statements: { text: string; parameters?: unknown[] }[]) {
      for (const st of statements) await pool.query(st.text, st.parameters ?? []);
    },
    async query(sql: string, params: unknown[] = []) {
      const n = sql.replace(/\s+/g, ' ').trim();

      if (n.startsWith('SELECT id AS user_id, email, name, role')) {
        const a = admins.get(String(params[0]));
        return { rows: a ? [a] : [], rowCount: a ? 1 : 0 };
      }

      if (n.startsWith('SELECT id, name, email FROM koinonia_admin_auth_users')) {
        const list = [...admins.values()].filter(a => ['owner', 'administrator', 'community_admin', 'community_animator'].includes(a.role))
          .map(a => ({ id: a.user_id, name: a.name, email: a.email }));
        return { rows: list, rowCount: list.length };
      }

      if (n.startsWith('SELECT 1 FROM koinonia_community_admins')) {
        const hit = assignments.some(a => a.community_id === params[0] && a.admin_user_id === params[1]);
        return { rows: hit ? [{ 1: 1 }] : [], rowCount: hit ? 1 : 0 };
      }

      if (n.startsWith('SELECT') && n.includes('FROM koinonia_communities WHERE id = $1')) {
        const row = communities.get(String(params[0]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }

      if (n.startsWith('INSERT INTO koinonia_communities')) {
        const [id, name, description, category, color, photo_key, read_only, status, actor] = params as [
          string, string, string, string, string, string | null, boolean, CommunityStatus, string,
        ];
        const now = new Date();
        const row: MemCommunity = {
          id, name, description, category, color, photo_key, read_only, status,
          created_by: actor, updated_by: actor, created_at: now, updated_at: now,
        };
        communities.set(id, row);
        return { rows: [row], rowCount: 1 };
      }

      if (n.startsWith('UPDATE koinonia_communities SET read_only = $2')) {
        const c = communities.get(String(params[0]));
        if (c) c.read_only = Boolean(params[1]);
        return { rows: [], rowCount: c ? 1 : 0 };
      }

      if (n.startsWith('UPDATE koinonia_communities SET')) {
        const [id, name, description, category, color, photo_key, read_only, status, actor] = params as [
          string, string, string, string, string, string | null, boolean, CommunityStatus, string,
        ];
        const cur = communities.get(id)!;
        const row: MemCommunity = { ...cur, name, description, category, color, photo_key, read_only, status, updated_by: actor, updated_at: new Date() };
        communities.set(id, row);
        return { rows: [row], rowCount: 1 };
      }

      if (n.startsWith('DELETE FROM koinonia_communities WHERE id = $1')) {
        const cid = String(params[0]);
        const existed = communities.delete(cid);
        for (let i = assignments.length - 1; i >= 0; i--) if (assignments[i]!.community_id === cid) assignments.splice(i, 1);
        for (let i = members.length - 1; i >= 0; i--) if (members[i]!.community_id === cid) members.splice(i, 1);
        for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.community_id === cid) messages.splice(i, 1);
        return { rows: [], rowCount: existed ? 1 : 0 };
      }

      if (n.startsWith('DELETE FROM koinonia_community_admins WHERE community_id = $1')) {
        const cid = String(params[0]);
        for (let i = assignments.length - 1; i >= 0; i--) if (assignments[i]!.community_id === cid) assignments.splice(i, 1);
        return { rows: [], rowCount: 1 };
      }

      if (n.startsWith('INSERT INTO koinonia_community_admins')) {
        const [cid, ids, actor] = params as [string, string[], string];
        for (const aid of ids) {
          if (admins.has(aid) && !assignments.some(a => a.community_id === cid && a.admin_user_id === aid)) {
            assignments.push({ community_id: cid, admin_user_id: aid, assigned_by: actor });
          }
        }
        return { rows: [], rowCount: ids.length };
      }

      if (n.includes('FROM unnest($1::text[]) AS c(id)')) {
        const ids = params[0] as string[];
        return {
          rows: ids.map(cid => ({
            community_id: cid,
            members_count: members.filter(m => m.community_id === cid && m.status === 'member').length,
            pending_count: members.filter(m => m.community_id === cid && m.status === 'pending').length,
            suspended_count: members.filter(m => m.community_id === cid && m.status === 'suspended').length,
            messages_count: messages.filter(m => m.community_id === cid).length,
          })),
        };
      }

      if (n.startsWith('SELECT ca.community_id, u.id, u.name, u.email FROM koinonia_community_admins')) {
        const ids = params[0] as string[];
        const rows = assignments.filter(a => ids.includes(a.community_id)).map(a => {
          const u = admins.get(a.admin_user_id)!;
          return { community_id: a.community_id, id: u.user_id, name: u.name, email: u.email };
        });
        return { rows };
      }

      if (n.includes('FROM koinonia_communities') && n.includes('ORDER BY') && !n.includes('koinonia_community_members')) {
        if (n.includes('JOIN koinonia_community_admins')) {
          const aid = String(params[0]);
          const rows = [...communities.values()].filter(c => assignments.some(a => a.community_id === c.id && a.admin_user_id === aid));
          return { rows };
        }
        return { rows: [...communities.values()] };
      }

      if (n.startsWith('SELECT status FROM koinonia_profiles WHERE user_id = $1')) {
        const p = profiles.get(String(params[0]));
        return { rows: p ? [{ status: p.status }] : [] };
      }

      if (n.startsWith('SELECT user_id FROM koinonia_profiles WHERE user_id = $1')) {
        const p = profiles.get(String(params[0]));
        return { rows: p ? [{ user_id: p.user_id }] : [] };
      }

      if (n.startsWith('SELECT display_name, email FROM koinonia_profiles WHERE user_id = $1')) {
        const p = profiles.get(String(params[0]));
        return { rows: p ? [{ display_name: p.display_name, email: p.email }] : [] };
      }

      if (n.startsWith('UPDATE koinonia_profiles SET status = $2')) {
        const p = profiles.get(String(params[0]));
        if (!p) return { rows: [], rowCount: 0 };
        p.status = params[1] as PlatformMemberStatus;
        return { rows: [], rowCount: 1 };
      }

      if (n.startsWith('SELECT user_id, display_name, email, status, data, created_at FROM koinonia_profiles')) {
        return { rows: [...profiles.values()] };
      }

      if (n.startsWith('SELECT cm.user_id, cm.community_id, c.name AS community_name')) {
        return {
          rows: members.map(m => ({
            user_id: m.user_id,
            community_id: m.community_id,
            community_name: communities.get(m.community_id)?.name ?? '',
            status: m.status,
            role: m.role,
          })),
        };
      }

      if (n.startsWith('SELECT c.id, c.name, c.description, c.category, c.color, c.photo_key, c.read_only')) {
        const uid = params[0] as string | null;
        const rows = [...communities.values()]
          .filter(c => c.status === 'active')
          .map(c => {
            const my = uid ? members.find(m => m.community_id === c.id && m.user_id === uid) : undefined;
            if (my?.status === 'suspended') return null;
            const adm = assignments.filter(a => a.community_id === c.id).map(a => admins.get(a.admin_user_id)?.name).filter(Boolean).join(', ');
            return {
              id: c.id,
              name: c.name,
              description: c.description,
              category: c.category,
              color: c.color,
              photo_key: c.photo_key,
              read_only: c.read_only,
              updated_at: c.updated_at,
              members_count: members.filter(m => m.community_id === c.id && m.status === 'member').length,
              admin_name: adm,
              my_status: my?.status ?? 'none',
              my_role: my?.role ?? null,
              decision_reason: my?.decision_reason ?? '',
              notifications_enabled: my?.notifications_enabled ?? true,
              unread_count: my?.status === 'member'
                ? messages.filter(msg => msg.community_id === c.id && msg.created_at > my.last_read_at && msg.sender_user_id !== uid).length
                : 0,
            };
          })
          .filter((r): r is NonNullable<typeof r> => r !== null);
        return { rows };
      }

      if (n.startsWith('SELECT status FROM koinonia_community_members WHERE community_id = $1 AND user_id = $2') ||
          n.startsWith('SELECT status, role FROM koinonia_community_members WHERE community_id = $1 AND user_id = $2')) {
        const m = members.find(x => x.community_id === params[0] && x.user_id === params[1]);
        return { rows: m ? [{ status: m.status, role: m.role }] : [] };
      }

      if (n.startsWith('SELECT 1 FROM koinonia_community_members WHERE community_id = $1 AND user_id = $2')) {
        const exists = members.some(member => member.community_id === params[0] && member.user_id === params[1]);
        return { rows: exists ? [{ exists: 1 }] : [] };
      }

      if (n.startsWith('INSERT INTO koinonia_community_members')) {
        const cid = String(params[0]);
        const uid = String(params[1]);
        const existing = members.find(x => x.community_id === cid && x.user_id === uid);
        const now = new Date();
        if (n.includes("'pending', 'member', ''")) {
          if (existing) {
            existing.status = 'pending';
            existing.decision_reason = '';
            existing.updated_at = now;
          } else {
            members.push({
              community_id: cid, user_id: uid, status: 'pending', role: 'member', decision_reason: '',
              decided_by: null, decided_at: null, notifications_enabled: true, last_read_at: now, created_at: now, updated_at: now,
            });
          }
          return { rows: [existing ?? members.at(-1)], rowCount: 1 };
        }
        const status = params[2] as MembershipStatus;
        const reason = String(params[3] ?? '');
        const actor = String(params[4] ?? '');
        if (existing) {
          existing.status = status;
          if (status === 'rejected' || status === 'suspended') existing.role = 'member';
          existing.decision_reason = reason;
          existing.decided_by = actor;
          existing.decided_at = now;
          existing.updated_at = now;
          return { rows: [existing], rowCount: 1 };
        }
        const created: MemMember = {
          community_id: cid, user_id: uid, status, role: 'member', decision_reason: reason,
          decided_by: actor, decided_at: now, notifications_enabled: true, last_read_at: now, created_at: now, updated_at: now,
        };
        members.push(created);
        return { rows: [created], rowCount: 1 };
      }

      if (n.startsWith('SELECT cm.community_id, c.name AS community_name')) {
        const all = Boolean(params[0]);
        const aid = String(params[1] ?? '');
        const cidFilter = params[2] as string | null;
        if (n.includes('WHERE cm.community_id = $1 AND cm.user_id = $2')) {
          const cid = String(params[0]);
          const uid = String(params[1]);
          const m = members.find(x => x.community_id === cid && x.user_id === uid);
          const p = profiles.get(uid);
          return {
            rows: m ? [{
              community_id: m.community_id, community_name: communities.get(cid)?.name ?? '', user_id: uid,
              status: m.status, role: m.role, decision_reason: m.decision_reason, notifications_enabled: m.notifications_enabled,
              created_at: m.created_at, decided_at: m.decided_at,
              display_name: p?.display_name ?? '', email: p?.email ?? '', profile_status: p?.status ?? 'active', profile_data: p?.data ?? {},
            }] : [],
          };
        }
        const list = members
          .filter(m => (!cidFilter || m.community_id === cidFilter) && (all || assignments.some(a => a.community_id === m.community_id && a.admin_user_id === aid)))
          .map(m => {
            const p = profiles.get(m.user_id);
            return {
              community_id: m.community_id, community_name: communities.get(m.community_id)?.name ?? '', user_id: m.user_id,
              status: m.status, role: m.role, decision_reason: m.decision_reason, notifications_enabled: m.notifications_enabled,
              created_at: m.created_at, decided_at: m.decided_at,
              display_name: p?.display_name ?? '', email: p?.email ?? '', profile_status: p?.status ?? 'active', profile_data: p?.data ?? {},
            };
          });
        return { rows: list };
      }

      if (n.startsWith('UPDATE koinonia_community_members SET role = $3')) {
        const m = members.find(x => x.community_id === params[0] && x.user_id === params[1] && x.status === 'member');
        if (!m) return { rows: [], rowCount: 0 };
        m.role = params[2] as MemberCommunityRole;
        return { rows: [{ community_id: m.community_id, user_id: m.user_id }], rowCount: 1 };
      }

      if (n.startsWith('UPDATE koinonia_community_members cm SET notifications_enabled = $3')) {
        const m = members.find(x => x.community_id === params[0] && x.user_id === params[1] && ['member', 'pending'].includes(x.status));
        const c = communities.get(String(params[0]));
        if (!m || !c || c.status !== 'active') return { rows: [], rowCount: 0 };
        m.notifications_enabled = Boolean(params[2]);
        return { rows: [], rowCount: 1 };
      }

      if (n.startsWith('UPDATE koinonia_community_members SET last_read_at = now()')) {
        const m = members.find(x => x.community_id === params[0] && x.user_id === params[1]);
        if (m) m.last_read_at = new Date();
        return { rows: [], rowCount: m ? 1 : 0 };
      }

      if (n.startsWith('DELETE FROM koinonia_community_members')) {
        const idx = members.findIndex(x => x.community_id === params[0] && x.user_id === params[1] && (!n.includes("status <> 'suspended'") || x.status !== 'suspended'));
        if (idx >= 0) members.splice(idx, 1);
        return { rows: [], rowCount: idx >= 0 ? 1 : 0 };
      }

      if (n.startsWith('SELECT id, community_id, sender_user_id, sender_name')) {
        const cid = String(params[0]);
        const rows = messages.filter(m => m.community_id === cid).reverse();
        return { rows };
      }

      if (n.startsWith('SELECT id, sender_user_id, audio_key FROM koinonia_community_messages')) {
        const msg = messages.find(x => x.community_id === params[0] && x.id === params[1]);
        return { rows: msg ? [msg] : [] };
      }

      if (n.startsWith('SELECT audio_key, audio_mime FROM koinonia_community_messages')) {
        const msg = messages.find(x => x.community_id === params[0] && x.id === params[1]);
        return { rows: msg ? [{ audio_key: msg.audio_key ?? null, audio_mime: msg.audio_mime ?? null }] : [] };
      }

      if (n.startsWith('UPDATE koinonia_community_messages SET pinned_at = NULL')) {
        for (const m of messages) {
          if (m.community_id === params[0]) { m.pinned_at = null; m.pinned_by = null; }
        }
        return { rows: [], rowCount: 1 };
      }

      if (n.startsWith('UPDATE koinonia_community_messages SET pinned_at = CASE')) {
        const msg = messages.find(x => x.community_id === params[0] && x.id === params[1]);
        if (!msg) return { rows: [], rowCount: 0 };
        const pinned = Boolean(params[2]);
        msg.pinned_at = pinned ? new Date() : null;
        msg.pinned_by = pinned ? String(params[3]) : null;
        return { rows: [msg], rowCount: 1 };
      }

      if (n.startsWith('INSERT INTO koinonia_community_messages')) {
        const now = new Date();
        let msg: MemMessage;
        if (n.includes("sender_role, body) VALUES ($1, $2, $3, $4, 'admin', $5)")) {
          const [id, community_id, sender_admin_id, sender_name, body] = params as [string, string, string, string, string];
          msg = { id, community_id, sender_user_id: null, sender_admin_id, sender_name, sender_role: 'admin', body, audio_key: null, audio_duration_ms: null, pinned_at: null, created_at: now };
        } else if (n.includes('audio_key, audio_duration_ms, audio_mime')) {
          const [id, community_id, sender_user_id, sender_name, sender_role, body, audio_key, audio_duration_ms, audio_mime] = params as [string, string, string, string, 'member' | 'moderator', string, string, number | null, string];
          msg = { id, community_id, sender_user_id, sender_admin_id: null, sender_name, sender_role, body, audio_key, audio_duration_ms, audio_mime, pinned_at: null, created_at: now };
        } else {
          const [id, community_id, sender_user_id, sender_name, sender_role, body] = params as [string, string, string, string, 'member' | 'moderator', string];
          msg = { id, community_id, sender_user_id, sender_admin_id: null, sender_name, sender_role, body, audio_key: null, audio_duration_ms: null, pinned_at: null, created_at: now };
        }
        messages.push(msg);
        return { rows: [msg], rowCount: 1 };
      }

      if (n.startsWith('SELECT cm.user_id, cm.status, cm.role, cm.created_at')) {
        const cid = String(params[0]);
        const rows = members
          .filter(x => x.community_id === cid && (x.status === 'pending' || x.status === 'member'))
          .map(x => ({
            user_id: x.user_id,
            status: x.status,
            role: x.role,
            created_at: x.created_at,
            display_name: profiles.get(x.user_id)?.display_name || 'Membre Koinonia',
          }));
        return { rows };
      }

      if (n.startsWith('UPDATE koinonia_community_members SET status = $3, decision_reason = $4, decided_at = now()')) {
        const m = members.find(x => x.community_id === params[0] && x.user_id === params[1]);
        if (!m) return { rows: [], rowCount: 0 };
        m.status = params[2] as MembershipStatus;
        m.decision_reason = String(params[3] ?? '');
        m.decided_at = new Date();
        return { rows: [m], rowCount: 1 };
      }

      if (n.startsWith('SELECT COALESCE(NULLIF(TRIM(display_name)')) {
        const p = profiles.get(String(params[0]));
        return { rows: [{ display_name: p?.display_name || 'Membre Koinonia' }] };
      }

      if (n.startsWith('DELETE FROM koinonia_community_messages')) {
        const idx = messages.findIndex(x => x.community_id === params[0] && x.id === params[1]);
        if (idx >= 0) messages.splice(idx, 1);
        return { rows: [], rowCount: idx >= 0 ? 1 : 0 };
      }

      return { rows: [], rowCount: 0 };
    },
  } as unknown as Parameters<typeof createApp>[0]['pool'];

  const adminAuth = {
    api: { async getSession() { return { user: { id: activeAdminId } }; } },
    async handler() { return Response.json({ status: true }); },
  } as unknown as NonNullable<Parameters<typeof createApp>[0]['adminAuth']>;

  const config = {
    origins: ['http://localhost:5173', 'http://localhost:8081'],
    API_URL: 'http://localhost:3000',
    NODE_ENV: 'test',
    DATA_DIR: '/tmp',
  } as unknown as Parameters<typeof createApp>[0]['config'];

  const r2Objects = new Map<string, { bytes: Buffer; contentType: string }>();
  const r2: R2Storage = {
    bucket: 'koinonia-r2-test',
    async uploadFile() { return { key: '', size: 0 }; },
    async uploadBuffer(key, body, contentType) {
      const bytes = Buffer.from(body);
      r2Objects.set(key, { bytes, contentType });
      return { key, size: bytes.length };
    },
    async exists(key) { return r2Objects.has(key); },
    async headObject(key) {
      const obj = r2Objects.get(key);
      return obj ? { size: obj.bytes.length, contentType: obj.contentType } : null;
    },
    async deleteKeys() {},
    async getSignedMediaUrl(key) { return `https://koinonia-r2-test.r2.cloudflarestorage.com/${key}`; },
    async readText() { return undefined; },
    async listObjects() {
      return { items: [...r2Objects].map(([key, obj]) => ({ key, size: obj.bytes.length })) };
    },
    async downloadFile() {},
    async getUsageStats() {
      return { configured: true, bucket: 'koinonia-r2-test', totalBytes: 0, objectCount: r2Objects.size, quotaBytes: 10 * 1024 * 1024 * 1024 };
    },
  };

  const app = createApp({
    config,
    pool,
    r2,
    adminAuth,
    verifyIdentity: async () => activeMobileId,
  });

  return {
    app,
    r2Objects,
    setAdmin(id: string) { activeAdminId = id; },
    setMobile(id: string) { activeMobileId = id; },
  };
}

test('Community lifecycle: creation, community_admin scoping, mandatory approval, suspension hiding, chat and deletion', async () => {
  const { app, setAdmin, setMobile } = createCommunityFixture();
  const adminHeaders = { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' };
  const mobileHeaders = { Authorization: 'Bearer mobile-token', 'X-Koinonia-Client': 'mobile', 'Content-Type': 'application/json' };

  // 1. Base vide -> aucune communauté de démonstration côté mobile
  assert.deepEqual(await (await app.request('/api/communities')).json(), []);

  // 2. Un administrateur crée 2 communautés et affecte comm-admin-1 uniquement à la première
  const createOne = await app.request('/api/admin/communities', {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({
      name: 'Intercession Matinale',
      description: 'Prière quotidienne à 5h30.',
      category: 'Prière',
      color: 'mint',
      readOnly: false,
      assignedAdminIds: ['comm-admin-1', 'animator-1'],
    }),
  });
  assert.equal(createOne.status, 201);
  const { item: comm1 } = await createOne.json();

  const createTwo = await app.request('/api/admin/communities', {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({
      name: 'Jeunesse Douala',
      description: 'Groupe des jeunes.',
      category: 'Jeunesse',
      color: 'blue',
      readOnly: true,
      assignedAdminIds: ['comm-admin-2'],
    }),
  });
  assert.equal(createTwo.status, 201);
  const { item: comm2 } = await createTwo.json();

  // 3. community_admin ne voit que sa communauté et ne peut ni créer ni suspendre ni supprimer
  setAdmin('comm-admin-1');
  const scopedList = await (await app.request('/api/admin/communities')).json();
  assert.deepEqual(scopedList.map((c: { id: string }) => c.id), [comm1.id]);
  assert.equal((await app.request('/api/admin/communities', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ name: 'Interdit' }) })).status, 403);
  assert.equal((await app.request(`/api/admin/communities/${comm2.id}` + '/members')).status, 403);
  const renamed = await app.request(`/api/admin/communities/${comm1.id}`, {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ name: 'Intercession du matin' }),
  });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).item.description, 'Prière quotidienne à 5h30.');
  assert.equal((await app.request(`/api/admin/communities/${comm1.id}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ status: 'suspended' }) })).status, 403);
  assert.equal((await app.request(`/api/admin/communities/${comm1.id}`, { method: 'DELETE', headers: adminHeaders })).status, 403);
  assert.equal((await app.request('/api/admin/members')).status, 403);

  // 4. Un éditeur Breakfast ne peut pas gérer les communautés
  setAdmin('editor-1');
  assert.equal((await app.request('/api/admin/communities')).status, 403);

  // 5. Validation admin obligatoire sur l'app mobile + chat réel
  setMobile('mobile-1');
  const joinRes = await app.request(`/api/communities/${comm1.id}/join`, { method: 'POST', headers: mobileHeaders });
  assert.equal(joinRes.status, 201);
  assert.equal((await joinRes.json()).status, 'pending');
  // Tant qu'il est en attente, impossible de lire ou écrire dans le chat
  assert.equal((await app.request(`/api/communities/${comm1.id}/messages`, { headers: mobileHeaders })).status, 403);

  // Un animateur valide les adhésions de son groupe, sans modifier sa fiche ou nommer de modérateurs.
  setAdmin('animator-1');
  assert.equal((await app.request(`/api/admin/communities/${comm2.id}/members`)).status, 403);
  assert.equal((await app.request(`/api/admin/communities/${comm1.id}`, {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ name: 'Nouveau nom' }),
  })).status, 403);
  assert.equal((await app.request(`/api/admin/communities/${comm1.id}/members/mobile-1`, {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ role: 'moderator' }),
  })).status, 403);
  assert.equal((await app.request(`/api/admin/memberships/${comm1.id}/mobile-inconnu`, {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ status: 'member' }),
  })).status, 404);
  const pending = await (await app.request('/api/admin/memberships')).json();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, 'pending');
  assert.equal(pending[0].displayName, 'Élise M.');

  const approve = await app.request(`/api/admin/memberships/${comm1.id}/mobile-1`, {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ status: 'member' }),
  });
  assert.equal(approve.status, 200);

  // Le membre peut désormais envoyer un message
  const msgRes = await app.request(`/api/communities/${comm1.id}/messages`, {
    method: 'POST', headers: mobileHeaders, body: JSON.stringify({ body: 'Bonjour la communauté 🙏' }),
  });
  assert.equal(msgRes.status, 201);
  const mobileMsgs = await (await app.request(`/api/communities/${comm1.id}/messages`, { headers: mobileHeaders })).json();
  assert.equal(mobileMsgs.length, 1);
  assert.equal(mobileMsgs[0].body, 'Bonjour la communauté 🙏');

  // 6. Mode lecture seule bloqué aux membres simples, autorisé à un animateur ('moderator') et aux admins
  setAdmin('admin-1');
  await app.request(`/api/communities/${comm2.id}/join`, { method: 'POST', headers: mobileHeaders });
  await app.request(`/api/admin/memberships/${comm2.id}/mobile-1`, {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ status: 'member' }),
  });
  assert.equal((await app.request(`/api/communities/${comm2.id}/messages`, {
    method: 'POST', headers: mobileHeaders, body: JSON.stringify({ body: 'Bloqué' }),
  })).status, 403);
  await app.request(`/api/admin/communities/${comm2.id}/members/mobile-1`, {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ role: 'moderator' }),
  });
  assert.equal((await app.request(`/api/communities/${comm2.id}/messages`, {
    method: 'POST', headers: mobileHeaders, body: JSON.stringify({ body: 'Annonce animateur' }),
  })).status, 201);

  // 7. Suspension d'un membre dans une communauté -> masque totalement le groupe à ce membre uniquement
  setAdmin('comm-admin-1');
  const suspendMem = await app.request(`/api/admin/communities/${comm1.id}/members/mobile-1`, {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ status: 'suspended', reason: 'Non-respect charte' }),
  });
  assert.equal(suspendMem.status, 200);
  const visibleToSuspended = await (await app.request('/api/communities', { headers: mobileHeaders })).json();
  assert.equal(visibleToSuspended.some((c: { id: string }) => c.id === comm1.id), false);
  assert.equal((await app.request(`/api/communities/${comm1.id}/messages`, { headers: mobileHeaders })).status, 404);
  assert.equal((await app.request(`/api/communities/${comm1.id}/join`, { method: 'POST', headers: mobileHeaders })).status, 404);

  // Mais un autre membre voit toujours comm1
  setMobile('mobile-2');
  const visibleToOther = await (await app.request('/api/communities', { headers: mobileHeaders })).json();
  assert.equal(visibleToOther.some((c: { id: string }) => c.id === comm1.id), true);

  // 8. Suspension globale de communauté par administrator -> masque à tous sur mobile
  setAdmin('admin-1');
  await app.request(`/api/admin/communities/${comm1.id}`, {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ status: 'suspended' }),
  });
  const afterCommSuspend = await (await app.request('/api/communities', { headers: mobileHeaders })).json();
  assert.equal(afterCommSuspend.some((c: { id: string }) => c.id === comm1.id), false);

  // 9. Suppression définitive
  const delRes = await app.request(`/api/admin/communities/${comm1.id}`, { method: 'DELETE', headers: adminHeaders });
  assert.equal(delRes.status, 200);
  const finalAdminList = await (await app.request('/api/admin/communities')).json();
  assert.deepEqual(finalAdminList.map((c: { id: string }) => c.id), [comm2.id]);

  // 10. Suspension globale d'un membre sur la plateforme -> masque ses communautés restantes
  setMobile('mobile-2');
  await app.request(`/api/communities/${comm2.id}/join`, { method: 'POST', headers: mobileHeaders });
  const beforePlatformSuspend = await (await app.request('/api/communities', { headers: mobileHeaders })).json();
  assert.equal(beforePlatformSuspend.length, 1);

  const platSuspend = await app.request('/api/admin/members/mobile-2/status', {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ status: 'suspended' }),
  });
  assert.equal(platSuspend.status, 200);
  assert.deepEqual(await (await app.request('/api/communities', { headers: mobileHeaders })).json(), []);
});

test('Community optional profile photo via R2 and circle preset/hex color selection', async () => {
  const { app, setAdmin } = createCommunityFixture();
  const adminHeaders = { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' };

  // Un admin de communauté peut importer une image pour photo de profil (mais pas une vidéo)
  setAdmin('comm-admin-1');
  const uploadRes = await app.request('/api/admin/media?filename=groupe.jpg&kind=image', {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array([255, 216, 255, 224]),
  });
  assert.equal(uploadRes.status, 201);
  const { item: uploadedPhoto } = await uploadRes.json();

  // Création par administrator avec couleur personnalisée hex + photo facultative
  setAdmin('admin-1');
  const createRes = await app.request('/api/admin/communities', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      name: 'Adoration & Feu',
      description: 'Communauté d’adoration.',
      category: 'Prière',
      color: '#4F46E5',
      photo: uploadedPhoto.key,
    }),
  });
  assert.equal(createRes.status, 201);
  const { item } = await createRes.json();
  assert.equal(item.hasPhoto, true);
  assert.equal(item.color, '#4F46E5');
  assert.ok(item.photoUrl);

  // La photo est servie publiquement sur mobile (HEAD 200 + GET 302) et exposée dans /api/communities
  const mobileList = await (await app.request('/api/communities')).json();
  assert.equal(mobileList[0].color, '#4F46E5');
  assert.ok(mobileList[0].photoUrl);
  assert.equal((await app.request(mobileList[0].photoUrl, { method: 'HEAD' })).status, 200);
  assert.equal((await app.request(mobileList[0].photoUrl)).status, 302);

  // Retrait facultatif de la photo + changement vers couleur cercle prédéfinie
  const clearPhotoRes = await app.request(`/api/admin/communities/${item.id}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({ photo: null, color: 'rose' }),
  });
  assert.equal(clearPhotoRes.status, 200);
  const { item: cleared } = await clearPhotoRes.json();
  assert.equal(cleared.hasPhoto, false);
  assert.equal(cleared.photoUrl, undefined);
  assert.equal(cleared.color, 'rose');
  assert.equal((await app.request(`/api/communities/${item.id}/photo`)).status, 404);
});

test('Mobile moderator powers (members, readOnly, pin, delete) and voice message upload/streaming', async () => {
  const { libraryItem } = await import('../src/media-library.js');
  assert.equal(libraryItem({ key: 'community-voices/c1/msg1.m4a', size: 4096 }), undefined);

  const { app, setAdmin, setMobile } = createCommunityFixture();
  const adminHeaders = { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' };
  const mobileHeaders = { Authorization: 'Bearer valid', 'X-Koinonia-Client': 'mobile', 'Content-Type': 'application/json' };

  setAdmin('admin-1');
  const created = await (await app.request('/api/admin/communities', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ name: 'Intercession Matinale', category: 'Prière', color: 'mint' }),
  })).json();
  const cid = created.item.id;

  // mobile-1 devient animateur, mobile-2 demande à rejoindre (pending)
  setMobile('mobile-1');
  await app.request(`/api/communities/${cid}/join`, { method: 'POST', headers: mobileHeaders });
  await app.request(`/api/admin/memberships/${cid}/mobile-1`, {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ status: 'member' }),
  });
  await app.request(`/api/admin/communities/${cid}/members/mobile-1`, {
    method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ role: 'moderator' }),
  });

  setMobile('mobile-2');
  await app.request(`/api/communities/${cid}/join`, { method: 'POST', headers: mobileHeaders });

  // Un membre en attente ou standard ne peut pas modérer
  assert.equal((await app.request(`/api/communities/${cid}/members`, { headers: mobileHeaders })).status, 403);

  // L'animateur mobile-1 voit la liste des membres + demandes et valide mobile-2
  setMobile('mobile-1');
  const membersRes = await (await app.request(`/api/communities/${cid}/members`, { headers: mobileHeaders })).json();
  assert.equal(membersRes.readOnly, false);
  assert.equal(membersRes.members.some((m: { userId: string; status: string }) => m.userId === 'mobile-2' && m.status === 'pending'), true);

  const approveRes = await app.request(`/api/communities/${cid}/members/mobile-2`, {
    method: 'PATCH', headers: mobileHeaders, body: JSON.stringify({ status: 'member' }),
  });
  assert.equal(approveRes.status, 200);

  // L'animateur active le mode lecture seule depuis l'app
  const roRes = await app.request(`/api/communities/${cid}/settings`, {
    method: 'PATCH', headers: mobileHeaders, body: JSON.stringify({ readOnly: true }),
  });
  assert.equal(roRes.status, 200);
  assert.equal((await roRes.json()).readOnly, true);

  // mobile-2 (membre standard) est bloqué en lecture seule, puis on repasse en ouvert
  setMobile('mobile-2');
  assert.equal((await app.request(`/api/communities/${cid}/messages`, {
    method: 'POST', headers: mobileHeaders, body: JSON.stringify({ body: 'Test' }),
  })).status, 403);

  setMobile('mobile-1');
  await app.request(`/api/communities/${cid}/settings`, {
    method: 'PATCH', headers: mobileHeaders, body: JSON.stringify({ readOnly: false }),
  });

  // mobile-2 envoie un message vocal multipart (> 3 Mo supporté jusqu'à 10 Mo)
  setMobile('mobile-2');
  const form = new FormData();
  const largeVoice = new Uint8Array(4 * 1024 * 1024);
  largeVoice.set([0, 0, 0, 24, 102, 116, 121, 112]);
  form.append('audio', new Blob([largeVoice], { type: 'audio/mp4' }), 'voice.m4a');
  form.append('durationMs', '4500');
  const voiceRes = await app.request(`/api/communities/${cid}/voice`, {
    method: 'POST',
    headers: { Authorization: 'Bearer valid', 'X-Koinonia-Client': 'mobile' },
    body: form,
  });
  assert.equal(voiceRes.status, 201);
  const { item: voiceMsg } = await voiceRes.json();
  assert.ok(voiceMsg.audioUrl);
  assert.equal(voiceMsg.audioDurationMs, 4500);

  // L'audio est accessible sur mobile et en admin (HEAD 200 + GET 302)
  assert.equal((await app.request(voiceMsg.audioUrl, { headers: { Authorization: 'Bearer valid' } })).status, 302);
  assert.equal((await app.request(`/api/admin/communities/${cid}/messages/${voiceMsg.id}/audio`)).status, 302);

  // L'animateur peut épingler puis supprimer le message de mobile-2
  setMobile('mobile-1');
  const pinRes = await app.request(`/api/communities/${cid}/messages/${voiceMsg.id}/pin`, {
    method: 'PATCH', headers: mobileHeaders, body: JSON.stringify({ pinned: true }),
  });
  assert.equal(pinRes.status, 200);
  assert.ok((await pinRes.json()).item.pinnedAt);

  const delRes = await app.request(`/api/communities/${cid}/messages/${voiceMsg.id}`, {
    method: 'DELETE', headers: mobileHeaders,
  });
  assert.equal(delRes.status, 200);
});

test('migration 015 wraps multi-statement DDL in DO block for Neon prepared execution', async () => {
  const { readFile } = await import('node:fs/promises');
  const sql = await readFile(new URL('../migrations/015_community_voice_and_moderation.sql', import.meta.url), 'utf8');
  assert.match(sql, /^\s*(?:--.*\n)*\s*DO\s+\$\$/i);
  assert.match(sql, /END\s+\$\$;\s*$/i);
});
