const { test } = require("node:test");
const assert = require("node:assert/strict");
const M = require("../web/model.js");
const { environment, Sheet } = require("./backend-fixture.cjs");

test("patch responses read only task dependencies, preserve sparse cells and remain idempotent", () => {
  const e = environment();
  e.sheets.Task.rows[0].push("Untouched formula");
  e.sheets.Task.rows[1].push("=SUM(1,2)");
  const payload = {
    key: "Task:task-1",
    status: "Completed",
    commandId: "patch-move",
  };
  const result = e.context.executeHubCommand("moveTask", payload, {
    response: "patch",
  });
  assert.equal(result.data.mode, "patch");
  assert.equal(result.data.tables.tasks[0].Status, "Completed");
  assert.equal(e.sheets.Learning.reads, 0);
  assert.equal(e.sheets.SKILLs.reads, 0);
  for (const name of ["Team", "Admins", "Task"])
    assert.equal(e.sheets[name].reads, 1);
  assert.equal(e.sheets.Task.rows[1][4], "=SUM(1,2)");
  assert.equal(e.sheets.Team.writes.length, 0);
  const writes = e.sheets.Task.writes.length;
  assert.equal(
    e.context.executeHubCommand("moveTask", payload, { response: "patch" })
      .unchanged,
    true,
  );
  assert.equal(e.sheets.Task.writes.length, writes);
  e.setEmail("member@example.com");
  assert.throws(
    () =>
      e.context.executeHubCommand(
        "moveTask",
        {
          ...payload,
          commandId: "forged-patch",
          email: "head@example.com",
        },
        { response: "patch" },
      ),
    /Admins sheet/,
  );
  assert.equal(e.locked(), false);
});

test("narrow command snapshots match full workbook mutations across event, skill, hierarchy and reference workflows", () => {
  const stamp = Date.parse("2026-10-19T12:00:00Z");
  const full = environment("head@example.com", stamp);
  const patch = environment("head@example.com", stamp);
  const plain = (value) => JSON.parse(JSON.stringify(value));
  let step = 0;
  function run(action, body, email = "head@example.com") {
    full.setEmail(email);
    patch.setEmail(email);
    const payload = {
      commandId: `command-${++step}`,
      newId: `item-${step}`,
      ...body,
    };
    const expected = full.context.executeHubCommand(action, payload);
    const actual = patch.context.executeHubCommand(action, payload, {
      response: "patch",
    });
    assert.equal(actual.success, true, action);
    assert.deepEqual(
      plain(patch.context.getTeamData()),
      plain(full.context.getTeamData()),
      action,
    );
    for (const [key, rows] of Object.entries(actual.data.tables))
      assert.deepEqual(
        plain(rows),
        plain(expected.data[key]),
        `${action}: ${key}`,
      );
    return expected.data;
  }
  run("saveTask", {
    title: "Narrow task",
    newId: "narrow-task",
    members: ["1", "2"],
    status: "Pending",
  });
  const task = "Task:task-narrow-task";
  run("moveTask", { key: task, status: "InProgress" });
  let db = run(
    "addTaskLink",
    { key: task, newId: "evidence", url: "https://example.com/evidence" },
    "member@example.com",
  );
  run(
    "removeTaskLink",
    { key: task, linkId: "task-link-evidence" },
    "member@example.com",
  );
  run("saveTask", {
    key: task,
    title: "Edited task",
    members: ["2"],
    status: "Completed",
  });
  run("archiveEvent", { key: task, archived: true });
  run("archiveEvent", { key: task, archived: false });
  for (const type of ["Meet", "Learning"]) {
    run("saveEvent", {
      type,
      title: type,
      newId: type,
      members: ["2"],
      date: "2026-10-18",
      loggingEnabled: true,
    });
    const key = `${type}:${type.toLowerCase()}-${type}`;
    db = run("completeEvent", { key }, "member@example.com");
    const submissionId = db.completions.at(-1)["Submission ID"];
    // A forged type must not select the sheet used for an authoritative review.
    run("reviewSubmission", {
      submissionId,
      type: "Task",
      decision: "Completed",
    });
    run("revertCompletion", { key, submissionId }, "member@example.com");
    db = run("completeEvent", { key }, "member@example.com");
    run("reviewSubmission", {
      submissionId: db.completions.at(-1)["Submission ID"],
      decision: "Rejected",
    });
    run("deleteEvent", { key });
  }
  db = run("saveSkillRequirements", {
    memberId: "2",
    requirements: [{ label: "Python", category: "Hard Skill", required: true }],
  });
  const skill = M.events(db).find((event) => event.requirement).key;
  run("completeEvent", { key: skill, score: 5 }, "member@example.com");
  db = run(
    "updateSkillCompletion",
    { key: skill, score: 8 },
    "member@example.com",
  );
  run(
    "revertCompletion",
    { key: skill, submissionId: db.completions.at(-1)["Submission ID"] },
    "member@example.com",
  );
  run("saveEvent", {
    type: "Skill",
    title: "Explicit skill",
    targetSkill: "Python",
    members: ["2"],
  });
  run(
    "addReference",
    { title: "Repository", url: "https://example.com/repo", newId: "repo" },
    "member@example.com",
  );
  run("deleteReference", { referenceId: "reference-repo" });
  run("saveHierarchy", {
    structure: {
      headId: "1",
      teams: [{ id: "software", name: "Software", color: "purple" }],
      memberships: [
        { teamId: "software", memberId: "1", role: "Leader" },
        { teamId: "software", memberId: "2", role: "Member" },
      ],
    },
  });
  run("removeMember", { memberId: "2" });
  run("deleteEvent", { key: task });
});

test("admins reject learning and attendance submissions to Uncompleted while preserving attempts and allowing resubmission", () => {
  for (const type of ["Meet", "Learning"]) {
    const e = environment();
    e.context.executeHubCommand("saveEvent", {
      type,
      title: "Rejectable " + type,
      newId: "rejectable",
      members: ["2"],
      date: "2026-10-18",
      loggingEnabled: true,
    });
    const key = type + ":" + type.toLowerCase() + "-rejectable";
    e.setEmail("member@example.com");
    const submitted = e.context.executeHubCommand("completeEvent", {
      key,
      newId: "first",
    });
    const submissionId = submitted.data.completions.at(-1)["Submission ID"];
    assert.throws(
      () =>
        e.context.executeHubCommand("reviewSubmission", {
          submissionId,
          decision: "Rejected",
        }),
      /Admins sheet/,
    );
    e.setEmail("head@example.com");
    const result = e.context.executeHubCommand("reviewSubmission", {
      submissionId,
      decision: "Rejected",
      note: type === "Meet" ? "No attendance recorded" : "",
      commandId: "reject-" + type,
    });
    const row = result.data.completions.at(-1);
    assert.equal(row.Status, "Uncompleted");
    assert.equal(row["Reviewer Email"], "head@example.com");
    assert.equal(M.pendingReviews(result.data).length, 0);
    const event = M.events(result.data).find((event) => event.key === key);
    assert.equal(event.totalCompleted, 0);
    assert.equal(
      M.eventState(event, result.data.team[1], "2026-10-18").canComplete,
      true,
    );
    assert.equal(
      JSON.parse(result.data.activity.at(-1).Details).decision,
      "Rejected",
    );
    assert.throws(
      () =>
        e.context.executeHubCommand("reviewSubmission", {
          submissionId,
          decision: "Completed",
        }),
      /no longer pending/,
    );
    e.setEmail("member@example.com");
    const again = e.context.executeHubCommand("completeEvent", {
      key,
      newId: "second",
    });
    assert.equal(again.data.completions.length, 2);
    assert.equal(again.data.completions[0].Status, "Uncompleted");
    assert.equal(again.data.completions[1].Status, "Pending");
  }
});

test("task saves read each existing table once and leave unchanged headers and cells alone", () => {
  const e = environment();
  e.sheets.Task.rows[0].push("Untouched formula");
  e.sheets.Task.rows[1].push("=SUM(1,2)");
  const payload = {
    key: "Task:task-1",
    status: "Completed",
    commandId: "fast-move",
  };
  const result = e.context.executeHubCommand("moveTask", payload);
  assert.equal(result.data.tasks[0].Status, "Completed");
  for (const sheet of Object.values(e.sheets)) {
    if (sheet.name !== "Activity") assert.equal(sheet.reads, 1, sheet.name);
  }
  assert.equal(e.sheets.Task.rows[1][4], "=SUM(1,2)");
  assert.ok(e.sheets.Task.writes.every((write) => write.row > 1));
  assert.equal(e.sheets.Team.writes.length, 0);
  const before = e.sheets.Task.writes.length;
  assert.equal(
    e.context.executeHubCommand("moveTask", payload).unchanged,
    true,
  );
  assert.equal(e.sheets.Task.writes.length, before);
});
test("a failed completion write cannot leave a successful command receipt that suppresses its retry", () => {
  const e = environment("member@example.com");
  const payload = {
    key: "Learning:learning-row-2",
    newId: "retry-submission",
    commandId: "retry-command",
  };
  e.sheets.Completion = new Sheet("Completion", [
    ["Submission ID", "Event ID", "Status"],
  ]);
  const append = e.sheets.Completion.appendRow.bind(e.sheets.Completion);
  e.sheets.Completion.appendRow = () => {
    throw new Error("Completion sheet unavailable");
  };
  assert.throws(
    () => e.context.executeHubCommand("completeEvent", payload),
    /Completion sheet unavailable/,
  );
  const history = e.context.getTeamData().activity;
  assert.equal(
    history.filter((row) => JSON.parse(row.Details).outcome === "Succeeded")
      .length,
    0,
  );
  e.sheets.Completion.appendRow = append;
  const result = e.context.executeHubCommand("completeEvent", payload);
  assert.equal(result.data.completions.length, 1);
  assert.equal(result.data.completions[0].Status, "Pending");
});
test("member removal preserves source rows and history while denying access and excluding inactive assignments", () => {
  const e = environment();
  e.sheets.Subteams = new Sheet("Subteams", [
    ["Subteam ID", "Name", "Color", "Active"],
    ["s1", "Software", "purple", true],
  ]);
  e.sheets.TeamMemberships = new Sheet("TeamMemberships", [
    ["Subteam ID", "Member ID", "Role", "Active"],
    ["s1", "1", "Leader", true],
    ["s1", "2", "Member", true],
  ]);
  e.sheets.Completion = new Sheet("Completion", [
    ["Submission ID", "Event ID", "Event Type", "Member ID", "Name", "Status"],
    [
      "old-attempt",
      "Learning:learning-row-2",
      "Learning",
      "2",
      "Member",
      "Pending",
    ],
  ]);
  e.sheets.Admins.appendRow(["member@example.com", true]);
  const before = e.context.getTeamData();
  const result = e.context.executeHubCommand("removeMember", {
    memberId: "2",
    commandId: "remove-2",
  });
  assert.equal(result.data.team.length, 2);
  assert.equal(result.data.team[1].Active, "FALSE");
  assert.equal(result.data.team[1].Name, "Member");
  assert.equal(result.data.memberships[1].Active, "FALSE");
  assert.deepEqual(
    JSON.parse(JSON.stringify(result.data.completions)),
    JSON.parse(JSON.stringify(before.completions)),
  );
  assert.equal(
    M.events(result.data).find((event) => event.key === "Task:task-1")
      .totalEligible,
    1,
  );
  assert.equal(M.pendingReviews(result.data).length, 0);
  assert.equal(
    M.resolveMember(result.data, "member@example.com").Name,
    "Member",
  );
  assert.equal(M.actor(result.data, "member@example.com"), null);
  assert.equal(
    e.context.executeHubCommand("removeMember", {
      memberId: "2",
      commandId: "remove-2",
    }).unchanged,
    true,
  );
  e.setEmail("member@example.com");
  assert.equal(e.context.getTeamData().activeUserSession.isAdmin, false);
  assert.throws(
    () =>
      e.context.executeHubCommand("saveTask", {
        title: "Forbidden",
        members: ["1"],
        email: "head@example.com",
      }),
    /Sign in/,
  );
});
test("member removal requires an admin and protects the overall leader, sole subteam leaders and last admin", () => {
  const e = environment("member@example.com");
  assert.throws(
    () =>
      e.context.executeHubCommand("removeMember", {
        memberId: "1",
        email: "head@example.com",
      }),
    /Admins/,
  );
  e.setEmail("head@example.com");
  assert.throws(
    () => e.context.executeHubCommand("removeMember", { memberId: "1" }),
    /new Team Leader/,
  );
  e.sheets.Subteams = new Sheet("Subteams", [
    ["Subteam ID", "Name", "Color", "Active"],
    ["s1", "Software", "purple", true],
  ]);
  e.sheets.TeamMemberships = new Sheet("TeamMemberships", [
    ["Subteam ID", "Member ID", "Role", "Active"],
    ["s1", "2", "Leader", true],
  ]);
  assert.throws(
    () => e.context.executeHubCommand("removeMember", { memberId: "2" }),
    /another leader for Software/,
  );
  e.sheets.Admins.rows[1][1] = false;
  e.sheets.Admins.appendRow(["member@example.com", true]);
  e.setEmail("member@example.com");
  assert.throws(
    () => e.context.executeHubCommand("removeMember", { memberId: "2" }),
    /at least one enabled admin/,
  );
});
test("production persists board moves and per-member requirements without losing ratings or other rows", () => {
  const e = environment();
  e.context.executeHubCommand("moveTask", {
    key: "Task:task-1",
    status: "InProgress",
  });
  assert.equal(e.sheets.Task.rows[1][2], "InProgress");
  const payload = {
    memberId: "2",
    requirements: [{ label: "Python", category: "Hard Skill", required: true }],
  };
  e.context.executeHubCommand("saveSkillRequirements", payload);
  e.setEmail("member@example.com");
  let db = e.context.getTeamData();
  const event = M.events(db).find((event) => event.requirement);
  e.context.executeHubCommand("completeEvent", { key: event.key, score: 5 });
  e.setEmail("head@example.com");
  e.context.executeHubCommand("saveSkillRequirements", {
    memberId: "1",
    requirements: [{ label: "Python", category: "Hard Skill", required: true }],
  });
  e.context.executeHubCommand("saveSkillRequirements", {
    ...payload,
    requirements: [
      { label: "Python", category: "Hard Skill", required: false },
    ],
  });
  db = e.context.getTeamData();
  assert.equal(db.skillRequirements.length, 2);
  assert.equal(M.requiredSkills(db, db.team[0]).length, 1);
  assert.equal(M.requiredSkills(db, db.team[1]).length, 0);
  assert.equal(M.skillGroups(db, db.team[1])[0].items[0].score, 5);
  assert.equal(db.completions.length, 1);
});
test("Apps Script reads Activity, sparse headers and two-row skill catalogue; session resolves only actual active email", () => {
  const e = environment();
  const data = e.context.getTeamData();
  assert.equal(data.activeUserSession.name, "Abdallah Allam");
  assert.equal(data.activeUserSession.isAdmin, true);
  assert.equal(data.learning[0].Link, "https://example.com/course");
  assert.equal(data.skills[0].Technology, "Editor");
  assert.ok(Array.isArray(data.activity));
  assert.ok(Array.isArray(data.completions));
  e.setEmail("");
  const anonymous = e.context.getTeamData();
  assert.equal(anonymous.activeUserSession.memberId, "");
  assert.equal(anonymous.activeUserSession.isAdmin, false);
});
test("production server rejects forged admin and member payload identities and always releases its lock", () => {
  const e = environment("member@example.com");
  assert.throws(
    () =>
      e.context.executeHubCommand("saveTask", {
        email: "head@example.com",
        title: "Forged",
        members: ["1"],
      }),
    /Admins sheet/,
  );
  assert.equal(e.locked(), false);
  assert.equal(e.sheets.Task.rows.length, 2);
  e.setEmail("");
  assert.throws(
    () =>
      e.context.executeHubCommand("completeEvent", {
        key: "Task:task-1",
        email: "head@example.com",
      }),
    /Sign in/,
  );
  assert.equal(e.locked(), false);
});
test("production persists personal task progress across board moves and patch reads", () => {
  const e = environment("member@example.com");
  assert.throws(
    () => e.context.executeHubCommand("completeEvent", { key: "Task:task-1" }),
    /personal completion toggle/,
  );
  const payload = { key: "Task:task-1", completed: true, newId: "mine", commandId: "mark-mine" };
  const saved = e.context.executeHubCommand("setTaskCompletion", payload, { response: "patch" });
  assert.equal(saved.data.tables.completions[0]["Member ID"], "2");
  assert.equal(saved.data.tables.completions[0]["Submission ID"], "task-completion-mine");
  assert.equal(e.context.executeHubCommand("setTaskCompletion", payload).unchanged, true);
  e.setEmail("head@example.com");
  let result = e.context.executeHubCommand("moveTask", {
    key: "Task:task-1",
    status: "Completed",
  });
  assert.equal(result.data.tasks[0].Status, "Completed");
  assert.equal(
    M.progress(result.data, result.data.team[1]).byType.Task.completed,
    1,
  );
  result = e.context.executeHubCommand("moveTask", {
    key: "Task:task-1",
    status: "Blocked",
  });
  assert.equal(
    M.progress(result.data, result.data.team[1]).byType.Task.completed,
    1,
  );
  assert.equal(M.progress(result.data, result.data.team[0]).byType.Task.completed, 0);
  assert.equal(result.data.completions.length, 1);
  e.setEmail("member@example.com");
  e.context.executeHubCommand("setTaskCompletion", { key: payload.key, completed: false });
  assert.equal(M.eventByKey(e.context.getTeamData(), payload.key).totalCompleted, 0);
  assert.equal(e.locked(), false);
});
test("the first personal completion gives manually entered task rows a stable event ID", () => {
  const e = environment("member@example.com");
  e.sheets.Task.rows[1][3] = "";
  const key = "Task:task-row-2";
  e.context.executeHubCommand("setTaskCompletion", { key, completed: true }, { response: "patch" });
  e.sheets.Task.rows.splice(1, 0, ["New sheet row", "", "Backlog", "another-task"]);
  const task = M.eventByKey(e.context.getTeamData(), key);
  assert.equal(task.title, "Build prototype");
  assert.equal(task.completed.has("2"), true);
});
test("task uploads preserve file bytes and team-wide Drive access, deduplicate and recover from failure", () => {
  const e = environment("member@example.com");
  const key = "Task:task-1";
  const base64 = Buffer.from("# Test attachment\nTeam notes").toString("base64");
  const payload = { key, upload: { name: "notes.md", base64 }, label: "Team notes", newId: "notes" };
  e.failSharing(true);
  assert.throws(() => e.context.executeHubCommand("addTaskAttachment", payload), /share the attachment/);
  assert.equal(e.files[0].trashed, true);
  assert.equal(M.eventByKey(e.context.getTeamData(), key).attachments.length, 0);
  e.failSharing(false);
  e.context.executeHubCommand("addTaskAttachment", payload, { response: "patch" });
  assert.equal(e.context.executeHubCommand("addTaskAttachment", payload).unchanged, true);
  assert.equal(e.files.length, 2);
  assert.equal(e.files[1].folderId, "1fU1YAA09Ket7o30FbEYcVSdcg1yXXMLx");
  assert.deepEqual(e.files[1].viewers, ["head@example.com"]);
  assert.equal(e.files[1].blob.mimeType, "text/markdown");
  assert.equal(Buffer.from(e.files[1].blob.bytes).toString("base64"), base64);
  e.setEmail("head@example.com");
  const [file] = M.eventByKey(e.context.getTeamData(), key).attachments;
  assert.equal(file.label, "Team notes");
  assert.equal(file.uploader, "Member");
  assert.match(file.url, /drive\.google\.com\/file\/d\/file-2\/view/);
  assert.throws(() => e.context.executeHubCommand("addTaskAttachment", {
    ...payload, newId: "wrong", upload: { name: "image.png", base64 },
  }), /file contents/);
  assert.equal(e.files.length, 2);
  for (const [name, bytes, mimeType] of [
    ["spec.pdf", Buffer.from("%PDF-1.4\nTest PDF"), "application/pdf"],
    ["diagram.png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2FYAAAAASUVORK5CYII=", "base64"), "image/png"],
  ]) {
    e.context.executeHubCommand("addTaskAttachment", {
      key, newId: name, upload: { name, base64: bytes.toString("base64") },
    });
    assert.equal(e.files.at(-1).blob.mimeType, mimeType);
    assert.deepEqual(Buffer.from(e.files.at(-1).blob.bytes), bytes);
  }
  assert.equal(M.eventByKey(e.context.getTeamData(), key).attachments.length, 3);
});
test("production edit preserves sparse columns and unrelated source data; rejects mutation POST from anonymous account", () => {
  const e = environment();
  e.context.executeHubCommand("saveEvent", {
    type: "Learning",
    key: "Learning:learning-row-2",
    title: "Updated course",
    members: ["1", "2"],
    link: "https://example.com/new",
  });
  const data = e.context.getTeamData();
  assert.equal(data.learning[0]["Topic name"], "Updated course");
  assert.equal(data.learning[0].Link, "https://example.com/new");
  assert.equal(e.sheets.Task.rows[1][0], "Build prototype");
  e.setEmail("");
  const body = e.context.doPost({
    postData: {
      contents: JSON.stringify({
        action: "saveTask",
        email: "head@example.com",
        title: "Forged",
        members: ["1"],
      }),
    },
  });
  assert.equal(JSON.parse(body).success, false);
});

test("production saves real evidence bytes and reviewer permissions, persists Pending, and only counts admin approval; undo preserves the file", () => {
  const e = environment("member@example.com");
  const bytes = Buffer.from("%PDF-1.4\nCourse certificate\n%%EOF");
  const upload = {
    name: "certificate.pdf",
    mimeType: "application/pdf",
    base64: bytes.toString("base64"),
  };
  let db = e.context.getTeamData();
  const key = M.events(db).find((r) => r.type === "Learning").key;
  const submit = e.context.executeHubCommand("completeEvent", {
    key,
    upload,
    evidence: "Finished the course",
    status: "Completed",
    email: "head@example.com",
    "Evidence URL": "https://forged.example",
  });
  const row = submit.data.completions[0];
  assert.equal(row.Status, "Pending");
  assert.equal(row.Email, "member@example.com");
  assert.equal(
    row["Evidence URL"],
    "https://drive.google.com/file/d/file-1/view",
  );
  assert.equal(row["Evidence File ID"], "file-1");
  assert.equal(row["Evidence Filename"], "certificate.pdf");
  assert.equal(row["Evidence Size"], bytes.length);
  assert.deepEqual(Buffer.from(e.files[0].blob.bytes), bytes);
  assert.deepEqual(e.files[0].viewers, ["head@example.com"]);
  assert.equal(e.files[0].owner, "member@example.com");
  assert.equal(M.progress(submit.data, submit.data.team[1]).completed, 0);
  e.context.executeHubCommand("completeEvent", { key, upload });
  assert.equal(e.files.length, 1);
  assert.throws(
    () =>
      e.context.executeHubCommand("reviewSubmission", {
        submissionId: row["Submission ID"],
        decision: "Completed",
        email: "head@example.com",
      }),
    /Admins sheet/,
  );
  e.setEmail("head@example.com");
  const approved = e.context.executeHubCommand("reviewSubmission", {
    submissionId: row["Submission ID"],
    decision: "Completed",
    note: "Certificate checked",
  });
  assert.equal(approved.data.completions[0].Status, "Completed");
  assert.equal(
    approved.data.completions[0]["Reviewer Email"],
    "head@example.com",
  );
  assert.equal(approved.data.logs[0]["Attendees/Completed"], "Member");
  assert.equal(M.progress(approved.data, approved.data.team[1]).completed, 1);
  e.setEmail("member@example.com");
  const undone = e.context.executeHubCommand("revertCompletion", {
    key,
    submissionId: row["Submission ID"],
  });
  assert.equal(undone.data.completions[0].Status, "Uncompleted");
  assert.equal(undone.data.logs[0]["Attendees/Completed"], "");
  assert.equal(e.files[0].trashed, false);
  assert.equal(undone.data.completions[0]["Evidence File ID"], "file-1");
  const updated = e.context.executeHubCommand("completeEvent", { key, upload });
  assert.equal(updated.data.completions.length, 2);
  assert.equal(e.files.length, 2);
  assert.equal(updated.data.completions[1].Status, "Pending");
  assert.equal(e.locked(), false);
});
test("production admin can approve their own attendance and the inbox only exposes current pending attempts", () => {
  const e = environment();
  e.context.executeHubCommand("saveEvent", {
    type: "Meet",
    title: "Admin meeting",
    members: ["1", "2"],
    date: "2026-10-15",
    loggingEnabled: true,
  });
  const event = M.events(e.context.getTeamData()).find(
    (row) => row.type === "Meet",
  );
  let result = e.context.executeHubCommand("completeEvent", { key: event.key });
  const first = result.data.completions.at(-1)["Submission ID"];
  assert.equal(M.pendingReviews(result.data).length, 1);
  assert.equal(
    M.progress(result.data, result.data.team[0]).byType.Meet.completed,
    0,
  );
  result = e.context.executeHubCommand("reviewSubmission", {
    submissionId: first,
    decision: "Completed",
  });
  assert.equal(M.pendingReviews(result.data).length, 0);
  assert.equal(
    result.data.completions.at(-1)["Reviewer Email"],
    "head@example.com",
  );
  assert.equal(
    M.progress(result.data, result.data.team[0]).byType.Meet.completed,
    1,
  );
  e.context.executeHubCommand("revertCompletion", {
    key: event.key,
    submissionId: first,
  });
  result = e.context.executeHubCommand("completeEvent", { key: event.key });
  const second = result.data.completions.at(-1)["Submission ID"];
  assert.notEqual(second, first);
  assert.equal(M.pendingReviews(result.data).length, 1);
  assert.equal(M.pendingReviews(result.data)[0]["Submission ID"], second);
  assert.throws(
    () =>
      e.context.executeHubCommand("reviewSubmission", {
        submissionId: first,
        decision: "Completed",
      }),
    /no longer pending/,
  );
  e.setEmail("member@example.com");
  assert.throws(
    () =>
      e.context.executeHubCommand("reviewSubmission", {
        submissionId: second,
        decision: "Completed",
        email: "head@example.com",
      }),
    /Admins sheet/,
  );
  assert.equal(e.locked(), false);
});

test("production accepts course completion without a file, requires review, and creates no Drive file", () => {
  const e = environment("member@example.com");
  const event = M.events(e.context.getTeamData()).find(
    (item) => item.type === "Learning",
  );
  let result = e.context.executeHubCommand("completeEvent", {
    key: event.key,
    evidence: "Finished the course",
  });
  assert.equal(result.data.completions[0].Status, "Pending");
  assert.equal(result.data.completions[0]["Evidence Filename"], "");
  assert.equal(e.files.length, 0);
  assert.equal(
    M.progress(result.data, result.data.team[1]).byType.Learning.completed,
    0,
  );
  e.setEmail("head@example.com");
  result = e.context.executeHubCommand("reviewSubmission", {
    submissionId: result.data.completions[0]["Submission ID"],
    decision: "Completed",
  });
  assert.equal(
    M.progress(result.data, result.data.team[1]).byType.Learning.completed,
    1,
  );
});

test("production retries do not duplicate event rows and failures record the real actor without sensitive payloads", () => {
  const e = environment();
  const payload = {
    type: "Meet",
    title: "Retry-safe meeting",
    date: "2026-10-18",
    members: ["1", "2"],
    newId: "stable-create",
  };
  e.context.executeHubCommand("saveEvent", payload);
  const duplicate = e.context.executeHubCommand("saveEvent", {
    ...payload,
    title: "Do not overwrite",
  });
  assert.equal(duplicate.unchanged, true);
  assert.equal(duplicate.data.meet.length, 1);
  assert.equal(duplicate.data.meet[0]["Meeting title"], payload.title);
  e.setEmail("member@example.com");
  assert.throws(
    () =>
      e.context.executeHubCommand("saveEvent", {
        ...payload,
        email: "head@example.com",
        upload: { base64: "PRIVATE_BYTES" },
      }),
    /Admins/,
  );
  const failure = e.context.getTeamData().activity.at(-1);
  assert.equal(failure.Email, "member@example.com");
  assert.equal(JSON.parse(failure.Details).outcome, "Failed");
  assert.equal(failure.Details.includes("PRIVATE_BYTES"), false);
  assert.equal(JSON.parse(failure.Details).requestId, "stable-create");
});

test("production task evidence is attributed to the assignee and preserved independently of board status", () => {
  const e = environment("member@example.com");
  const result = e.context.executeHubCommand("addTaskLink", {
    key: "Task:task-1",
    url: "https://example.com/result",
    kind: "Completion",
    note: "Test result",
    newId: "task-proof",
    memberId: "1",
  });
  const event = M.events(result.data).find((item) => item.type === "Task");
  assert.equal(event.links[0].memberId, "2");
  assert.equal(event.row.Status, "Pending");
  assert.equal(event.links[0].url, "https://example.com/result");
  assert.equal(event.links[0].note, undefined);
  assert.equal(event.links[0].kind, undefined);
  assert.equal(result.data.activity.at(-1).Action, "addTaskLink");
});

test("production refuses invalid evidence before upload and removes files on failed reviewer sharing or persistence", () => {
  const e = environment("member@example.com");
  const key = M.events(e.context.getTeamData()).find(
    (r) => r.type === "Learning",
  ).key;
  const upload = {
    name: "certificate.pdf",
    mimeType: "application/pdf",
    base64: Buffer.from("%PDF-1.4\n%%EOF").toString("base64"),
  };
  assert.throws(
    () =>
      e.context.executeHubCommand("completeEvent", {
        key,
        upload: { ...upload, base64: "PHNjcmlwdD4=" },
      }),
    /contents/,
  );
  assert.equal(e.files.length, 0);
  e.failSharing(true);
  assert.throws(
    () => e.context.executeHubCommand("completeEvent", { key, upload }),
    /Could not share evidence/,
  );
  assert.equal(e.files[0].trashed, true);
  assert.equal(e.context.getTeamData().completions.length, 0);
  e.failSharing(false);
  e.sheets.Completion = new Sheet("Completion", [["Timestamp", "Event ID"]]);
  e.sheets.Completion.appendRow = () => {
    throw new Error("Sheet write failed");
  };
  assert.throws(
    () => e.context.executeHubCommand("completeEvent", { key, upload }),
    /Sheet write failed/,
  );
  assert.equal(e.files[1].trashed, true);
  assert.equal(e.context.getTeamData().completions.length, 0);
  assert.equal(e.locked(), false);
});

test("a Drive limit or authorization failure leaves attendance eligible for a file-free retry", () => {
  const e = environment();
  const key = "Meet:meet-drive-blocked";
  e.context.executeHubCommand("saveEvent", {
    type: "Meet", title: "Evidence upload recovery", newId: "drive-blocked",
    date: "2026-12-07", members: ["2"], loggingEnabled: true,
  });
  e.setEmail("member@example.com");
  const submission = { key, newId: "incident", commandId: "incident", evidence: "Attended" };
  const upload = {
    name: "attendance.pdf",
    mimeType: "application/pdf",
    base64: Buffer.from("%PDF-1.4\nTest evidence").toString("base64"),
  };
  for (const message of ["Authorization is required to call DriveApp.createFolder", "تم تجاوز الحد: Drive."]) {
    e.context.DriveApp.createFolder = () => { throw new Error(message); };
    assert.throws(() => e.context.executeHubCommand("completeEvent", { ...submission, upload }), {
      message: M.EVIDENCE_UPLOAD_FAILURE + " " + message,
    });
    const data = e.context.getTeamData();
    assert.equal(data.completions.length, 0);
    assert.equal(JSON.parse(data.activity.at(-1).Details).outcome, "Failed");
    assert.ok(JSON.parse(data.activity.at(-1).Details).error.includes(message));
  }
  e.context.executeHubCommand("completeEvent", submission);
  assert.equal(e.context.executeHubCommand("completeEvent", submission).unchanged, true);
  const [record] = e.context.getTeamData().completions;
  assert.equal(record.Status, "Pending");
  assert.equal(record.Evidence, "Attended");
  assert.equal(record["Evidence File ID"], "");
});

test("production persists co-leadership and support across subteams, safely disables removed relationships, and rejects leader privilege escalation", () => {
  const e = environment();
  const structure = {
    headId: "1",
    teams: [
      {
        id: "software",
        name: "Software",
        description: "Product",
        color: "purple",
      },
      {
        id: "hardware",
        name: "Hardware",
        description: "Device",
        color: "teal",
      },
    ],
    memberships: [
      { teamId: "software", memberId: "1", role: "Leader" },
      { teamId: "software", memberId: "2", role: "Leader" },
      { teamId: "hardware", memberId: "1", role: "Leader" },
      { teamId: "hardware", memberId: "2", role: "Support" },
    ],
  };
  let db = e.context.executeHubCommand("saveHierarchy", { structure }).data;
  assert.equal(db.subteams.length, 2);
  assert.equal(db.memberships.length, 4);
  assert.equal(db.team[1].Role, "Leader");
  e.setEmail("member@example.com");
  assert.equal(e.context.getTeamData().activeUserSession.isAdmin, false);
  assert.throws(
    () => e.context.executeHubCommand("saveHierarchy", { structure }),
    /Admins sheet/,
  );
  e.setEmail("head@example.com");
  const next = {
    ...structure,
    teams: [{ ...structure.teams[0], name: "Software & AI" }],
    memberships: structure.memberships.filter((r) => r.teamId === "software"),
  };
  db = e.context.executeHubCommand("saveHierarchy", { structure: next }).data;
  assert.equal(db.subteams.length, 2);
  assert.equal(db.memberships.length, 4);
  assert.equal(M.teamStructure(db).teams[0].name, "Software & AI");
  assert.equal(M.teamStructure(db).memberships.length, 2);
  assert.equal(db.team[1].Name, "Member");
  assert.equal(db.subteams[1].Active, "FALSE");
  assert.equal(db.memberships.filter((r) => r.Active === "FALSE").length, 2);
});
test("production skill reset and update persist without changing source profile ratings or duplicating completion counts", () => {
  const e = environment();
  e.context.executeHubCommand("saveSkillRequirements", {
    memberId: "2",
    requirements: [{ label: "Python", category: "Hard Skill", required: true }],
  });
  e.setEmail("member@example.com");
  const key = M.events(e.context.getTeamData()).find((r) => r.requirement).key;
  e.context.executeHubCommand("completeEvent", { key, score: 6 });
  let db = e.context.executeHubCommand("updateSkillCompletion", {
    key,
    score: 8,
  }).data;
  assert.equal(db.completions.length, 2);
  assert.equal(M.events(db).find((r) => r.key === key).totalCompleted, 1);
  assert.equal(M.skillGroups(db, db.team[1])[0].items[0].score, 8);
  db = e.context.executeHubCommand("revertCompletion", {
    key,
    submissionId: db.completions.at(-1)["Submission ID"],
  }).data;
  assert.equal(M.skillGroups(db, db.team[1])[0].items.length, 0);
  assert.equal(M.events(db).find((r) => r.key === key).totalCompleted, 0);
  assert.equal(db.completions[1].Score, 8);
  db = e.context.executeHubCommand("completeEvent", { key, score: 4 }).data;
  assert.equal(M.skillGroups(db, db.team[1])[0].items[0].score, 4);
  assert.equal(db.completions.length, 3);
});
