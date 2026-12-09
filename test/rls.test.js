import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';

// 1. Load .env.test via dotenv
const testEnvPath = path.resolve(process.cwd(), '.env.test');
if (fs.existsSync(testEnvPath)) {
  dotenv.config({ path: testEnvPath, override: true });
}

// 2. Read .env to compare URLs and prevent accidental runs against production
const prodEnvPath = path.resolve(process.cwd(), '.env');
let prodUrl = null;
if (fs.existsSync(prodEnvPath)) {
  const prodEnvContent = fs.readFileSync(prodEnvPath, 'utf8');
  const match = prodEnvContent.match(/VITE_SUPABASE_URL\s*=\s*([^\r\n#]+)/);
  if (match) {
    prodUrl = match[1].trim().replace(/^["']|["']$/g, '');
  }
}

const SUPABASE_URL = process.env.SUPABASE_TEST_URL || process.env.VITE_SUPABASE_URL || 'http://127.0.0.1:54321';
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// 3. REFUSE TO RUN if test URL equals production URL
if (prodUrl && SUPABASE_URL) {
  const normTest = SUPABASE_URL.trim().toLowerCase().replace(/\/$/, '');
  const normProd = prodUrl.trim().toLowerCase().replace(/\/$/, '');
  if (normTest === normProd) {
    throw new Error(
      `CRITICAL SAFETY ABORT: SUPABASE_TEST_URL (${SUPABASE_URL}) equals the production URL in .env (${prodUrl}). Tests must ONLY run against a dedicated test database.`
    );
  }
}

describe('Phase D: Supabase RLS & Role Matrix Security Tests', () => {
  let adminClient;
  let anonClient;
  const users = {};
  const clients = {};
  // Random suffix ensures each test run creates unique users
  const runId = crypto.randomUUID().slice(0, 8);
  let teamWorkspace;
  let classroomWorkspace;
  let teamRepo;
  let studentARepo;
  let assignment;
  let submissionA;

  before(async (t) => {
    if (!SERVICE_ROLE_KEY) {
      t.diagnostic('Skipping live DB tests: SUPABASE_SERVICE_ROLE_KEY is not set in environment.');
      t.diagnostic('To run against your test project:');
      t.diagnostic('  $env:SUPABASE_SERVICE_ROLE_KEY="<your-test-service-role-key>"; npm run test:rls');
      return;
    }

    adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    anonClient = createClient(SUPABASE_URL, ANON_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    // Verify __test_project_marker exists (defense-in-depth beyond URL check)
    const { error: markerErr } = await adminClient
      .from('__test_project_marker')
      .select('*')
      .limit(1);
    if (markerErr && (markerErr.message?.includes('does not exist') || markerErr.code === '42P01' || markerErr.code === 'PGRST204')) {
      throw new Error(
        `SAFETY ABORT: public.__test_project_marker table does not exist on ${SUPABASE_URL}. ` +
        'Create it with: CREATE TABLE IF NOT EXISTS public.__test_project_marker (created_at timestamptz default now());'
      );
    }

    const roles = ['owner', 'admin', 'studentA', 'studentB', 'viewer', 'outsider'];
    for (const r of roles) {
      const email = `test_${r}_${runId}@testcollabspace.internal`;
      const password = 'TestSecurePassword123!';
      const { data, error } = await adminClient.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { full_name: `Test User ${r}` },
      });
      if (error) throw error;
      users[r] = data.user;

      const userClient = createClient(SUPABASE_URL, ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const { error: signinError } = await userClient.auth.signInWithPassword({
        email,
        password,
      });
      if (signinError) throw signinError;
      clients[r] = userClient;
    }

    // 1. Create Team Workspace (owned by 'owner')
    const { data: wsTeam, error: teamErr } = await clients.owner
      .from('workspaces')
      .insert({ name: 'Security Audit Team', type: 'team', owner_id: users.owner.id })
      .select('*')
      .single();
    if (teamErr) throw teamErr;
    teamWorkspace = wsTeam;

    // 2. Create Classroom Workspace (owned by 'owner')
    const { data: wsClass, error: classErr } = await clients.owner
      .from('workspaces')
      .insert({ name: 'Security Audit Classroom', type: 'classroom', owner_id: users.owner.id })
      .select('*')
      .single();
    if (classErr) throw classErr;
    classroomWorkspace = wsClass;

    // Add members using adminClient in harness only
    const { error: memErr } = await adminClient.from('workspace_members').insert([
      // Team members
      { workspace_id: teamWorkspace.id, user_id: users.admin.id, role: 'admin' },
      { workspace_id: teamWorkspace.id, user_id: users.studentA.id, role: 'contributor' },
      { workspace_id: teamWorkspace.id, user_id: users.viewer.id, role: 'viewer' },
      // Classroom members
      { workspace_id: classroomWorkspace.id, user_id: users.admin.id, role: 'admin' },
      { workspace_id: classroomWorkspace.id, user_id: users.studentA.id, role: 'contributor' },
      { workspace_id: classroomWorkspace.id, user_id: users.studentB.id, role: 'contributor' },
      { workspace_id: classroomWorkspace.id, user_id: users.viewer.id, role: 'viewer' },
    ]);
    if (memErr) throw memErr;

    // Student A creates repo in Classroom
    const { data: repoA, error: repoErr } = await clients.studentA
      .from('repositories')
      .insert({
        workspace_id: classroomWorkspace.id,
        name: 'student-a-project',
        created_by: users.studentA.id,
      })
      .select('*')
      .single();
    if (repoErr) throw repoErr;
    studentARepo = repoA;

    // Student A creates a file
    await clients.studentA.from('repository_files').insert({
      repository_id: studentARepo.id,
      name: 'solution.py',
      content: 'print("Student A secret solution")',
    });

    // Owner creates an assignment
    const { data: asgn, error: asgnErr } = await clients.owner
      .from('assignments')
      .insert({
        workspace_id: classroomWorkspace.id,
        title: 'Midterm Coding Assessment',
        created_by: users.owner.id,
        max_points: 100,
      })
      .select('*')
      .single();
    if (asgnErr) throw asgnErr;
    assignment = asgn;

    // Student A submits
    const { data: sub, error: subErr } = await clients.studentA
      .from('submissions')
      .insert({
        assignment_id: assignment.id,
        student_id: users.studentA.id,
        repository_id: studentARepo.id,
        status: 'submitted',
      })
      .select('*')
      .single();
    if (subErr) throw subErr;
    submissionA = sub;
  });

  after(async () => {
    if (adminClient && users) {
      // Clean up join_attempts for test users
      const userIds = Object.values(users).map((u) => u.id).filter(Boolean);
      if (userIds.length > 0) {
        try {
          await adminClient
            .from('join_attempts')
            .delete()
            .in('user_id', userIds);
        } catch {}
      }

      // Delete test users (cascades workspaces, memberships, etc.)
      for (const u of Object.values(users)) {
        try {
          await adminClient.auth.admin.deleteUser(u.id);
        } catch {}
      }
    }
  });

  test('1. Prove: anon cannot read or write ANY table', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    const tables = [
      'workspaces', 'workspace_members', 'repositories', 'repository_files',
      'branches', 'commits', 'commit_files', 'assignments', 'submissions',
      'grades', 'activities', 'notifications', 'pull_requests', 'repository_stars', 'profiles'
    ];

    for (const table of tables) {
      const { data } = await anonClient.from(table).select('*').limit(1);
      assert.ok(data === null || data.length === 0, `Anon should not read ${table}`);

      const { error: insertError } = await anonClient.from(table).insert({});
      assert.ok(insertError !== null, `Anon insert on ${table} must be rejected`);
    }
  });

  test('2. Prove: anon cannot call any RPC', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    const { error: err1 } = await anonClient.rpc('join_workspace', { code: 'TEAM-TEST' });
    assert.ok(err1 !== null, 'Anon must not execute join_workspace');

    const { error: err2 } = await anonClient.rpc('list_workspace_members', { workspace_id: teamWorkspace.id });
    assert.ok(err2 !== null, 'Anon must not execute list_workspace_members');

    const { error: err3 } = await anonClient.rpc('notify_workspace_members', {
      workspace_id: teamWorkspace.id,
      title: 'Spam',
    });
    assert.ok(err3 !== null, 'Anon must not execute notify_workspace_members');
  });

  test('3. Prove: outsider cannot see workspaces, join codes or members', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    const { data: ws } = await clients.outsider
      .from('workspaces')
      .select('id, name, join_code')
      .eq('id', teamWorkspace.id);
    assert.equal(ws.length, 0, 'Outsider must not see private workspaces or join codes');

    const { data: members } = await clients.outsider
      .from('workspace_members')
      .select('*')
      .eq('workspace_id', teamWorkspace.id);
    assert.equal(members.length, 0, 'Outsider must not see workspace members');
  });

  test('4. Prove: non-member cannot call list_workspace_members', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    const { error } = await clients.outsider.rpc('list_workspace_members', {
      workspace_id: teamWorkspace.id,
    });
    assert.ok(error?.message?.includes('Access denied'), 'Non-member must be denied list_workspace_members');
  });

  test('5. Prove: contributor cannot call notify_workspace_members', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    const { error } = await clients.studentA.rpc('notify_workspace_members', {
      workspace_id: teamWorkspace.id,
      title: 'Announcement',
    });
    assert.ok(error?.message?.includes('Permission denied'), 'Contributor must not call notify_workspace_members');
  });

  test('6. Prove: admin cannot change workspaces.owner_id or type', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    const { error: errOwner } = await clients.admin
      .from('workspaces')
      .update({ owner_id: users.admin.id })
      .eq('id', teamWorkspace.id);
    assert.ok(errOwner !== null, 'Admin changing owner_id must be blocked by trigger');

    const { error: errType } = await clients.admin
      .from('workspaces')
      .update({ type: 'classroom' })
      .eq('id', teamWorkspace.id);
    assert.ok(errType !== null, 'Admin changing type must be blocked by trigger');
  });

  test('7. Prove: contributors and viewers cannot read other users profile email', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    // 1. Direct query on profiles is own-row only
    const { data: profile } = await clients.studentA
      .from('profiles')
      .select('id, full_name, email')
      .eq('id', users.studentB.id);
    assert.equal(profile.length, 0, 'Direct select on another user profile must return 0 rows');

    // 2. list_workspace_members RPC returns NULL email for non-staff
    const { data: memberList } = await clients.studentA.rpc('list_workspace_members', {
      workspace_id: classroomWorkspace.id,
    });
    assert.ok(memberList.length > 0);
    for (const m of memberList) {
      assert.equal(m.email, null, 'Email must be NULL when queried by contributor or viewer');
    }

    // 3. list_workspace_members RPC DOES return email for owner/admin
    const { data: staffMemberList } = await clients.owner.rpc('list_workspace_members', {
      workspace_id: classroomWorkspace.id,
    });
    const studentEntry = staffMemberList.find((m) => m.user_id === users.studentA.id);
    assert.ok(studentEntry?.email !== null, 'Owner must be able to view member email');
  });

  test('8. Prove: student submission automatically creates staff notifications', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    // Check notifications for owner and admin
    const { data: ownerNotifs } = await clients.owner
      .from('notifications')
      .select('*')
      .eq('type', 'submission_received');
    assert.ok(ownerNotifs.length > 0, 'Owner must receive notification on student submission');

    const { data: adminNotifs } = await clients.admin
      .from('notifications')
      .select('*')
      .eq('type', 'submission_received');
    assert.ok(adminNotifs.length > 0, 'Admin must receive notification on student submission');
  });

  test('9. Prove: in classroom workspace, viewer has no repo access and Student B cannot see Student A repo', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    // Viewer in classroom
    const { data: viewerRepos } = await clients.viewer
      .from('repositories')
      .select('*')
      .eq('workspace_id', classroomWorkspace.id);
    assert.equal(viewerRepos.length, 0, 'Viewer has no repo read access in classroom workspace');

    const { error: viewerCreateErr } = await clients.viewer
      .from('repositories')
      .insert({
        workspace_id: classroomWorkspace.id,
        name: 'viewer-illegal',
        created_by: users.viewer.id,
      });
    assert.ok(viewerCreateErr !== null, 'Viewer cannot create repo in classroom workspace');

    // Student B cannot see Student A's repo or files
    const { data: repoB } = await clients.studentB
      .from('repositories')
      .select('*')
      .eq('id', studentARepo.id);
    assert.equal(repoB.length, 0, 'Student B cannot see Student A repo in classroom');

    const { data: filesB } = await clients.studentB
      .from('repository_files')
      .select('*')
      .eq('repository_id', studentARepo.id);
    assert.equal(filesB.length, 0, 'Student B cannot see Student A files in classroom');
  });

  test('10. Prove: nobody can set a member role to owner', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    // Admin attempting to promote anyone to owner (RLS USING filters out non-owners -> 0 rows updated or error)
    const { data: adminRows, error: errAdmin } = await clients.admin
      .from('workspace_members')
      .update({ role: 'owner' })
      .eq('workspace_id', teamWorkspace.id)
      .eq('user_id', users.studentA.id)
      .select('*');
    assert.ok(errAdmin !== null || (Array.isArray(adminRows) && adminRows.length === 0), 'Admin must not promote to owner');

    // Verify with service role that studentA role did not change
    const { data: verifyMember } = await adminClient
      .from('workspace_members')
      .select('role')
      .eq('workspace_id', teamWorkspace.id)
      .eq('user_id', users.studentA.id)
      .single();
    assert.equal(verifyMember?.role, 'contributor');

    // Even owner cannot update role to owner (prevents unauthorized co-ownership)
    const { error: errOwner } = await clients.owner
      .from('workspace_members')
      .update({ role: 'owner' })
      .eq('workspace_id', teamWorkspace.id)
      .eq('user_id', users.studentA.id);
    assert.ok(errOwner !== null, 'Owner update role to owner must be rejected by RLS check');
  });

  test('11. Prove: self-insert as owner fails', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    const { error } = await clients.outsider
      .from('workspace_members')
      .insert({
        workspace_id: teamWorkspace.id,
        user_id: users.outsider.id,
        role: 'owner',
      });
    assert.ok(error !== null, 'Self-inserting as owner must be rejected by RLS');
  });

  test('12. Prove: student cannot change grade or feedback', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    const { error } = await clients.studentA
      .from('submissions')
      .update({ grade: 100, feedback: 'Tampered' })
      .eq('id', submissionA.id);
    assert.ok(error !== null, 'Student tampering with grade must be blocked by trigger');
  });

  test('13. Prove: contributor can write in a team workspace', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    const { data: repo, error: repoErr } = await clients.studentA
      .from('repositories')
      .insert({
        workspace_id: teamWorkspace.id,
        name: 'team-collab-repo',
        created_by: users.studentA.id,
      })
      .select('*')
      .single();
    assert.equal(repoErr, null);
    teamRepo = repo;

    const { error: fileErr } = await clients.studentA
      .from('repository_files')
      .insert({
        repository_id: repo.id,
        name: 'team_code.py',
        content: 'print("team code")',
      });
    assert.equal(fileErr, null, 'Contributor should write files in team workspace');
  });

  test('14. Prove: join_workspace rate limiting and identical errors', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    // join_workspace now returns {ok:false, error:'...'} on failures instead of throwing
    const { data: d1, error: err1 } = await clients.outsider.rpc('join_workspace', { code: 'INVALID-CODE-999' });
    assert.equal(err1, null, 'RPC should not throw on invalid code');
    assert.equal(d1?.ok, false, 'Should return ok:false for invalid code');
    assert.ok(d1?.error?.includes('Invalid workspace code.'));

    let rateLimited = false;
    for (let i = 0; i < 11; i++) {
      const { data, error } = await clients.outsider.rpc('join_workspace', { code: `FAKE-${i}` });
      // Rate limit exceeded still RAISE EXCEPTIONs (returns as error)
      if (error?.message?.includes('Too many join attempts')) {
        rateLimited = true;
        break;
      }
      // Failures before rate limit return as data with ok:false
      if (data?.ok === false) continue;
    }
    assert.ok(rateLimited, 'User must be rate limited after 10 join attempts');

    // Prove that failed attempts persisted in join_attempts (not rolled back)
    const { data: attempts, error: attErr } = await adminClient
      .from('join_attempts')
      .select('id, action')
      .eq('user_id', users.outsider.id);
    assert.equal(attErr, null, 'Should be able to query join_attempts with service role');
    assert.ok(attempts && attempts.length >= 10, `join_attempts must retain >= 10 rows, got ${attempts?.length}`);
  });

  test('15. Prove: direct notification insert fails and activity spoofing fails', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    const { error: notifErr } = await clients.studentA
      .from('notifications')
      .insert({
        user_id: users.studentB.id,
        type: 'spam',
        title: 'Unsolicited Spam',
      });
    assert.ok(notifErr !== null, 'Direct notification insert must fail under RLS');

    const { error: spoofErr } = await clients.studentA
      .from('activities')
      .insert({
        actor_id: users.owner.id,
        workspace_id: teamWorkspace.id,
        type: 'spoof',
      });
    assert.ok(spoofErr !== null, 'Spoofed activity actor_id must fail');
  });

  test('16. Prove: owner can delete workspace and owner membership cascades cleanly (Item 1)', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    // Create a temporary workspace for this cascade test
    const { data: tempWs, error: createErr } = await clients.owner
      .from('workspaces')
      .insert({ name: 'Temp Cascade Workspace', type: 'team', owner_id: users.owner.id })
      .select('*')
      .single();
    assert.equal(createErr, null, 'Owner must be able to create workspace');

    // Confirm owner membership exists
    const { data: memsBefore } = await adminClient
      .from('workspace_members')
      .select('*')
      .eq('workspace_id', tempWs.id)
      .eq('user_id', users.owner.id);
    assert.equal(memsBefore?.length, 1, 'Owner member row must exist');

    // Directly deleting owner membership row must FAIL (prevent_owner_member_delete at trigger depth 1)
    const { error: directDelErr } = await adminClient
      .from('workspace_members')
      .delete()
      .eq('workspace_id', tempWs.id)
      .eq('user_id', users.owner.id);
    assert.ok(directDelErr !== null, 'Direct deletion of owner membership must be blocked');

    // Deleting the workspace itself must CASCADE and succeed
    const { error: wsDelErr } = await clients.owner
      .from('workspaces')
      .delete()
      .eq('id', tempWs.id);
    assert.equal(wsDelErr, null, 'Owner must be able to delete their workspace');

    // Verify member row is gone
    const { data: memsAfter } = await adminClient
      .from('workspace_members')
      .select('*')
      .eq('workspace_id', tempWs.id);
    assert.equal(memsAfter?.length, 0, 'Workspace members must be cleanly cascaded');
  });

  test('17. Prove: deleting a user via service role cascades cleanly (Item 1)', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    // Create a temporary user
    const tempEmail = `cascade_user_${Date.now()}@testcollabspace.internal`;
    const { data: tempUser, error: userCreateErr } = await adminClient.auth.admin.createUser({
      email: tempEmail,
      password: 'CascadePassword123!',
      email_confirm: true,
      user_metadata: { full_name: 'Cascade User' },
    });
    assert.equal(userCreateErr, null);

    // Create a workspace owned by this temporary user
    const { data: tempUserWs } = await adminClient
      .from('workspaces')
      .insert({ name: 'User Cascade WS', type: 'team', owner_id: tempUser.user.id })
      .select('*')
      .single();

    // Deleting the user via adminClient must cleanly cascade without trigger blocking
    const { error: deleteUserErr } = await adminClient.auth.admin.deleteUser(tempUser.user.id);
    assert.equal(deleteUserErr, null, 'Service role user deletion must cascade cleanly');
  });

  test('18. Prove: join codes - client override ignored, direct update blocked, RPC restricted (Item 3)', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    // 1. Weak client-supplied code is overridden by trigger to TEAM-[A-Z0-9]{8}
    const { data: wsWithWeakCode, error: insertErr } = await clients.owner
      .from('workspaces')
      .insert({
        name: 'Auto Join Code WS',
        type: 'team',
        owner_id: users.owner.id,
        join_code: 'WEAK-12', // Attempt to supply weak code
      })
      .select('*')
      .single();
    assert.equal(insertErr, null);
    assert.notEqual(wsWithWeakCode.join_code, 'WEAK-12', 'Trigger must override client-supplied join code');
    assert.match(wsWithWeakCode.join_code, /^TEAM-[A-Z0-9]{8}$/, 'Generated join code must match format');

    // 2. Owner and admin direct update of join_code fails at BEFORE UPDATE trigger
    const { error: ownerDirectUpdateErr } = await clients.owner
      .from('workspaces')
      .update({ join_code: 'TEAM-HACKED99' })
      .eq('id', wsWithWeakCode.id);
    assert.ok(ownerDirectUpdateErr !== null, 'Owner direct update to join_code must be rejected by trigger');

    const { error: adminDirectUpdateErr } = await clients.admin
      .from('workspaces')
      .update({ join_code: 'TEAM-HACKED88' })
      .eq('id', teamWorkspace.id);
    assert.ok(adminDirectUpdateErr !== null, 'Admin direct update to join_code must be rejected by trigger');

    // 3. Contributor/outsider calling regenerate_join_code returns failure JSON
    const { data: contributorRegenData, error: contributorRegenErr } = await clients.studentA.rpc('regenerate_join_code', {
      workspace_id: wsWithWeakCode.id,
    });
    // regenerate_join_code now returns JSON text on permission denied
    if (contributorRegenErr) {
      assert.ok(contributorRegenErr.message?.includes('Permission denied'), 'Contributor regeneration should be denied');
    } else {
      // Parse the JSON response
      const parsed = typeof contributorRegenData === 'string' ? JSON.parse(contributorRegenData) : contributorRegenData;
      assert.equal(parsed.ok, false, 'Contributor regeneration should return ok:false');
      assert.ok(parsed.error?.includes('Permission denied'), 'Contributor must be denied regeneration');
    }

    // 4. Owner calling regenerate_join_code succeeds
    const { data: newCode, error: ownerRegenErr } = await clients.owner.rpc('regenerate_join_code', {
      workspace_id: wsWithWeakCode.id,
    });
    assert.equal(ownerRegenErr, null);
    assert.match(newCode, /^TEAM-[A-Z0-9]{8}$/);
    // 5. Separate rate-limiting: failed regeneration attempt by studentA logs action='regenerate'
    const { count: regenCount, error: regenQueryErr } = await adminClient
      .from('join_attempts')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', users.studentA.id)
      .eq('action', 'regenerate');
    assert.equal(regenQueryErr, null);
    assert.ok(regenCount >= 1, 'Failed regenerate attempt must be logged with action = regenerate');

    // Cleanup
    await adminClient.from('workspaces').delete().eq('id', wsWithWeakCode.id);
  });

  test('19. Prove: pull request merge permissions and merged_by enforcement (Item 6)', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    // 1. BEFORE INSERT guards:
    // Spoofing author_id must fail
    const { error: spoofAuthorErr } = await clients.studentA
      .from('pull_requests')
      .insert({
        repository_id: studentARepo.id,
        title: 'Spoofed Author PR',
        author_id: users.owner.id,
        source_branch: 'feature',
        target_branch: 'main',
        status: 'open',
      });
    assert.ok(spoofAuthorErr !== null, 'Inserting PR with spoofed author_id must fail');

    // Inserting with status = 'merged' must fail
    const { error: insertMergedErr } = await clients.studentA
      .from('pull_requests')
      .insert({
        repository_id: studentARepo.id,
        title: 'Pre-merged PR',
        author_id: users.studentA.id,
        source_branch: 'feature',
        target_branch: 'main',
        status: 'merged',
      });
    assert.ok(insertMergedErr !== null, 'Inserting PR with non-open status must fail');

    // Inserting with non-null merged_by must fail
    const { error: insertMergedByErr } = await clients.studentA
      .from('pull_requests')
      .insert({
        repository_id: studentARepo.id,
        title: 'Tampered merged_by PR',
        author_id: users.studentA.id,
        source_branch: 'feature',
        target_branch: 'main',
        status: 'open',
        merged_by: users.studentA.id,
      });
    assert.ok(insertMergedByErr !== null, 'Inserting PR with merged_by set must fail');

    // Student A creates a valid PR on their repo
    const { data: pr, error: prErr } = await clients.studentA
      .from('pull_requests')
      .insert({
        repository_id: studentARepo.id,
        title: 'Feature implementation PR',
        author_id: users.studentA.id,
        source_branch: 'feature',
        target_branch: 'main',
        status: 'open',
      })
      .select('*')
      .single();
    assert.equal(prErr, null, 'Author should create pull request');

    // Author can close and reopen their own PR
    const { error: closeErr } = await clients.studentA
      .from('pull_requests')
      .update({ status: 'closed' })
      .eq('id', pr.id);
    assert.equal(closeErr, null, 'Author can close their PR');

    const { error: reopenErr } = await clients.studentA
      .from('pull_requests')
      .update({ status: 'open' })
      .eq('id', pr.id);
    assert.equal(reopenErr, null, 'Author can reopen their PR');

    // Student A (contributor/author) CANNOT set status = 'merged'
    const { error: nonStaffMergeErr } = await clients.studentA
      .from('pull_requests')
      .update({ status: 'merged', merged_by: users.studentA.id })
      .eq('id', pr.id);
    assert.ok(nonStaffMergeErr !== null, 'Non-staff author cannot merge PR');

    // Owner CAN set status = 'merged' with merged_by = owner.id
    const { error: staffMergeErr } = await clients.owner
      .from('pull_requests')
      .update({ status: 'merged', merged_by: users.owner.id })
      .eq('id', pr.id);
    assert.equal(staffMergeErr, null, 'Owner must be able to merge PR');

    // Staff cannot set merged_by to someone else
    const { error: spoofMergeErr } = await clients.owner
      .from('pull_requests')
      .update({ merged_by: users.studentA.id })
      .eq('id', pr.id);
    assert.ok(spoofMergeErr !== null, 'merged_by must equal authenticated caller');

    // Updating a PR description/title when already merged should succeed without re-evaluating merge rules
    const { error: postMergeEditErr } = await clients.owner
      .from('pull_requests')
      .update({ title: 'Feature implementation PR (Final)' })
      .eq('id', pr.id);
    assert.equal(postMergeEditErr, null, 'Editing already-merged PR title should not trigger merge error');

    // 2. author_id is immutable (Item 3)
    const { error: immutableAuthorErr } = await clients.owner
      .from('pull_requests')
      .update({ author_id: users.owner.id })
      .eq('id', pr.id);
    assert.ok(immutableAuthorErr !== null && immutableAuthorErr.message.includes('author_id is immutable'), 'author_id must be immutable');

    // 3. repository_id is immutable (Item 3)
    let targetRepoId = teamRepo?.id;
    if (!targetRepoId) {
      const { data: fallbackRepo } = await clients.owner
        .from('repositories')
        .insert({
          workspace_id: teamWorkspace.id,
          name: 'immutable-target-repo',
          created_by: users.owner.id,
        })
        .select('id')
        .single();
      targetRepoId = fallbackRepo.id;
    }
    const { error: immutableRepoErr } = await clients.owner
      .from('pull_requests')
      .update({ repository_id: targetRepoId })
      .eq('id', pr.id);
    assert.ok(immutableRepoErr !== null && immutableRepoErr.message.includes('repository_id is immutable'), 'repository_id must be immutable');

    // 4. Non-member cannot update PR (caller role is NULL -> 0 rows matched under RLS) (Item 3)
    const { data: nonMemberRows, error: nonMemberUpdateErr } = await clients.outsider
      .from('pull_requests')
      .update({ title: 'Outsider tampered title' })
      .eq('id', pr.id)
      .select('*');
    assert.ok(
      nonMemberUpdateErr !== null || (Array.isArray(nonMemberRows) && nonMemberRows.length === 0),
      'Non-member must be denied from updating pull request'
    );
    const { data: verifyPr } = await adminClient
      .from('pull_requests')
      .select('title')
      .eq('id', pr.id)
      .single();
    assert.notEqual(verifyPr?.title, 'Outsider tampered title');

    // 5. Only owner/admin may leave 'merged' status; author cannot un-merge (Item 3)
    const { error: authorUnmergeErr } = await clients.studentA
      .from('pull_requests')
      .update({ status: 'open' })
      .eq('id', pr.id);
    assert.ok(authorUnmergeErr !== null, 'PR author cannot change status once merged');

    // Owner CAN leave 'merged' status
    const { error: ownerUnmergeErr } = await clients.owner
      .from('pull_requests')
      .update({ status: 'open' })
      .eq('id', pr.id);
    assert.equal(ownerUnmergeErr, null, 'Owner can change status from merged');
  });

  test('20. Prove: created_by spoofing on repositories fails, others cannot read, and classroom isolation holds', async (t) => {
    if (!SERVICE_ROLE_KEY) return t.skip('Requires live test environment credentials');

    // 1. Contributor cannot insert repo with someone else's created_by in classroom
    const { error: spoofClassroomErr } = await clients.studentA
      .from('repositories')
      .insert({
        workspace_id: classroomWorkspace.id,
        name: 'spoofed-by-student-a',
        created_by: users.studentB.id,
      })
      .select('*');
    assert.ok(spoofClassroomErr !== null, 'Student A must be blocked from inserting repo with Student B created_by');

    // 2. Even admin cannot insert repo with someone else's created_by in team workspace
    const { error: spoofTeamErr } = await clients.admin
      .from('repositories')
      .insert({
        workspace_id: teamWorkspace.id,
        name: 'spoofed-by-admin',
        created_by: users.studentA.id,
      })
      .select('*');
    assert.ok(spoofTeamErr !== null, 'Admin must be blocked from inserting repo with another user created_by');

    // 3. NULL created_by is blocked
    const { error: nullCreatorErr } = await clients.studentA
      .from('repositories')
      .insert({
        workspace_id: classroomWorkspace.id,
        name: 'spoofed-null-creator',
        created_by: null,
      });
    assert.ok(nullCreatorErr !== null, 'NULL created_by must be blocked by WITH CHECK');

    // Confirm spoofed rows were never persisted
    const { data: leakedRows } = await adminClient
      .from('repositories')
      .select('id, name')
      .in('name', ['spoofed-by-student-a', 'spoofed-by-admin', 'spoofed-null-creator']);
    assert.equal(leakedRows?.length || 0, 0, 'No spoofed repository rows should exist');

    // 4. Classroom isolation holds: other students/viewers/outsiders cannot read or mutate Student A repo
    for (const [label, client] of [
      ['studentB', clients.studentB],
      ['viewer', clients.viewer],
      ['outsider', clients.outsider],
    ]) {
      const { data: readAttempt } = await client
        .from('repositories')
        .select('*')
        .eq('id', studentARepo.id);
      assert.equal(readAttempt?.length || 0, 0, `${label} must not read Student A classroom repo`);
    }

    const { error: insertFileErr } = await clients.studentB
      .from('repository_files')
      .insert({
        repository_id: studentARepo.id,
        name: 'hijack.py',
        content: 'print("pwned")',
      });
    assert.ok(insertFileErr !== null, 'Student B must not write files into Student A classroom repo');

    const { data: updateRows, error: updateErr } = await clients.studentB
      .from('repositories')
      .update({ name: 'hijacked-name' })
      .eq('id', studentARepo.id)
      .select('*');
    assert.ok(updateErr !== null || (updateRows?.length || 0) === 0, 'Student B must not update Student A repo');

    const { data: deleteRows, error: deleteErr } = await clients.studentB
      .from('repositories')
      .delete()
      .eq('id', studentARepo.id)
      .select('*');
    assert.ok(deleteErr !== null || (deleteRows?.length || 0) === 0, 'Student B must not delete Student A repo');

    // 5. Classroom staff (owner and admin) retain read visibility
    for (const [label, client] of [['owner', clients.owner], ['admin', clients.admin]]) {
      const { data: staffRead, error: staffErr } = await client
        .from('repositories')
        .select('id')
        .eq('id', studentARepo.id);
      assert.equal(staffErr, null);
      assert.equal(staffRead?.length, 1, `Classroom ${label} must retain read access to student repo`);
    }

    // 6. Direct authenticated RPC execution of generate_join_code is revoked (BEFORE INSERT trigger uses SECURITY DEFINER)
    const { error: directGenErr } = await clients.owner.rpc('generate_join_code');
    assert.ok(directGenErr !== null, 'Direct call to generate_join_code must be rejected for authenticated');
  });
});
