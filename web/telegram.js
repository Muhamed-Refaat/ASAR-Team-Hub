/* Public notification formatting only. Bot credentials belong in Script Properties. */
const HubTelegram = (() => {
  const types = ["Task", "Meet", "Learning"];
  const clean = (value) => String(value == null ? "" : value).trim();
  const clip = (value, max) => {
    const text = clean(value);
    if (text.length <= max) return text;
    let cut = text.slice(0, max - 1);
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
    return cut + "…";
  };
  // Telegram entity positions use UTF-16 units, matching JavaScript string offsets.
  // Only presentation styles are accepted; sheet content is always literal text.
  function entities(text, values) {
    let end = 0;
    const boundary = (at) =>
      !(
        at > 0 &&
        /[\uD800-\uDBFF]/.test(text[at - 1]) &&
        /[\uDC00-\uDFFF]/.test(text[at] || "")
      );
    return (Array.isArray(values) ? values : [])
      .filter(
        (item) =>
          item &&
          ["bold", "italic"].includes(item.type) &&
          Number.isInteger(item.offset) &&
          Number.isInteger(item.length) &&
          item.offset >= 0 &&
          item.length > 0 &&
          item.offset + item.length <= text.length &&
          boundary(item.offset) &&
          boundary(item.offset + item.length),
      )
      .sort((a, b) => a.offset - b.offset)
      .filter((item) => {
        if (item.offset < end) return false;
        end = item.offset + item.length;
        return true;
      })
      .map(({ type, offset, length }) => ({ type, offset, length }));
  }
  function fragments(text, styles) {
    text = String(text || "");
    const parts = [];
    let at = 0;
    for (const item of entities(text, styles)) {
      if (item.offset > at)
        parts.push({ text: text.slice(at, item.offset), type: "" });
      at = item.offset + item.length;
      parts.push({ text: text.slice(item.offset, at), type: item.type });
    }
    if (at < text.length) parts.push({ text: text.slice(at), type: "" });
    return parts;
  }
  function dateLabel(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean(value));
    return match
      ? `${Number(match[3])} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(match[2]) - 1]} ${match[1]} (Cairo)`
      : clean(value);
  }
  function cairoNow() {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Cairo", year: "numeric", month: "2-digit",
      day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date()).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
  }
  function meetingPhase(event, now) {
    const date = now.slice(0, 10);
    if (!event.meetingDate) return "unscheduled";
    if (event.meetingDate > date) return "upcoming";
    if (event.meetingDate < date) return "past";
    return event.meetingTime && event.meetingTime <= now.slice(11, 16)
      ? "started" : "today";
  }
  function announcementState(model, event, now) {
    if (event.type === "Task") return model.status(event.row.Status);
    if (event.type === "Meet") return [
      meetingPhase(event, now || cairoNow()), event.meetingDate, event.meetingTime,
      event.obligation, event.loggingEnabled,
    ].join("|");
    return "course";
  }
  function details(row) {
    try {
      const value = JSON.parse(row.Details || "{}");
      return value && !Array.isArray(value) && typeof value === "object"
        ? value
        : {};
    } catch (_) {
      return {};
    }
  }
  function creations(db) {
    return new Map(
      (db.activity || []).flatMap((row) => {
        const data = details(row);
        return ["saveTask", "saveEvent"].includes(row.Action) &&
          data.created === true &&
          types.includes(data.type)
          ? [[data.event, row]]
          : [];
      }),
    );
  }
  function deliveries(db, chatId) {
    return new Map(
      (db.activity || []).flatMap((row) => {
        const data = details(row);
        return row.Action === "telegramNotification" &&
          data.event &&
          data.telegram &&
          (chatId === undefined || data.telegram.chatId === chatId)
          ? [[data.event, { ...data.telegram, actor: row.Email }]]
          : [];
      }),
    );
  }
  function currentDelivery(delivery, state) {
    if (!delivery) return null;
    if (delivery.state) return delivery.state === state ? delivery : null;
    const text = delivery.text || "";
    const taskStatus = /^.+ Status: (Backlog|Pending|In progress|Blocked|Completed)$/m.exec(text)?.[1];
    if (taskStatus) return taskStatus.replace("In progress", "InProgress") === state ? delivery : null;
    const meetingDate = /^.+ Meeting date: (.+)$/m.exec(text)?.[1];
    if (meetingDate) {
      const [phase, date, time] = state.split("|");
      return phase === "upcoming" && !time && meetingDate === dateLabel(date) ? delivery : null;
    }
    return delivery;
  }
  function url(value) {
    let text = clean(value);
    if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/|$)/i.test(text))
      text = "https://" + text;
    return /^https?:\/\/[^\s<>"']+$/i.test(text) ? text : "";
  }
  function preview(model, db, key, hubUrl, now = cairoNow()) {
    const creation = creations(db).get(key);
    const event = model.eventByKey(db, key);
    if (
      !event ||
      !types.includes(event.type) ||
      (!creation && event.type !== "Learning")
    )
      throw new Error(
        "Choose a saved course, newly created task or meeting to announce.",
      );
    if (event.archived)
      throw new Error("Restore this event before announcing it.");
    const state = announcementState(model, event, now);
    const updatedTask = (db.activity || []).some((row) => {
      const item = details(row);
      return item.event === key && item.outcome === "Succeeded" &&
        (row.Action === "moveTask" || row.Action === "saveTask" && item.created === false);
    });
    let text = "";
    const styles = [];
    const add = (value, type) => {
      value = String(value);
      if (type && value.length)
        styles.push({ type, offset: text.length, length: value.length });
      text += value;
    };
    const line = (icon, label, value) => {
      add(icon + " ");
      add(label + ":", "bold");
      add(" " + value + "\n");
    };
    add(
      {
        Task: {
          Backlog: updatedTask ? "📌 TASK IN BACKLOG" : "📌 NEW TASK",
          Pending: updatedTask ? "📌 TASK PENDING" : "📌 NEW TASK",
          InProgress: "🔵 TASK IN PROGRESS",
          Blocked: "🔴 TASK BLOCKED",
          Completed: "✅ TASK COMPLETED",
        }[state],
        Meet: {
          upcoming: "📅 UPCOMING MEETING",
          today: "📅 MEETING TODAY",
          started: "📅 MEETING STARTED",
          past: "📋 PAST MEETING",
          unscheduled: "📅 MEETING TO BE SCHEDULED",
        }[meetingPhase(event, now)],
        Learning: "🎓 NEW COURSE",
      }[event.type],
      "bold",
    );
    add("\n");
    add("ASAR Team Hub", "italic");
    add("\n\n");
    add(clip(event.title, 240), "bold");
    add("\n\n");
    if (event.meetingDate) {
      const date = dateLabel(event.meetingDate);
      line("🗓️", "Meeting date", event.meetingTime
        ? date.replace(" (Cairo)", ` at ${event.meetingTime} (Cairo)`) : date);
    }
    if (event.type === "Meet") {
      line("👥", "Meeting obligation", event.obligation);
      line("📝", "Attendance logging", event.loggingEnabled ? "Open" : "Closed");
    }
    if (event.due) line("⏳", "Due", dateLabel(event.due));
    if (event.type === "Task") {
      const status = model.status(event.row.Status);
      line(
        {
          Backlog: "🗂️",
          Pending: "🟡",
          InProgress: "🔵",
          Blocked: "🔴",
          Completed: "✅",
        }[status] || "📍",
        "Status",
        status.replace("InProgress", "In progress"),
      );
    }
    const names = event.eligible.map((member) => clean(member.Name) +
      (event.optionalMembers.has(model.memberKey(member)) ? " (optional)" : ""));
    line(
      "👥",
      "Assigned to",
      clip(names.slice(0, 5).join(", ") || "No members assigned", 650) +
        (names.length > 5 ? ` +${names.length - 5} more` : ""),
    );
    if (event.description) {
      add("\n📝 ");
      add("Details", "bold");
      add("\n" + clip(event.description, 900) + "\n");
    }
    const link = url(event.row.Link || event.row.Attachments);
    if (link) {
      add("\n");
      if (link.length <= 1000)
        line(
          "🔗",
          { Meet: "Join meeting", Learning: "Course", Task: "Reference" }[
            event.type
          ],
          link,
        );
      else add("🔗 Open Team Hub for the event link.\n");
    } else if (event.type === "Meet" && event.row.Attachments)
      line("📍", "Location", clip(event.row.Attachments, 300));
    const creator = creation ? model.actor(db, creation.Email) : null;
    if (creator) {
      add("\n");
      line("👤", "Created by", clip(creator.Name, 160));
    }
    add("\n");
    return {
      key,
      type: event.type,
      state,
      title: event.title,
      text,
      entities: styles,
      url: /^https:\/\//i.test(url(hubUrl)) ? url(hubUrl) : "",
    };
  }
  function clientPreview(model, db, key) {
    const meta = db.telegram || {};
    let message = preview(model, db, key, meta.url || "");
    const delivery = meta.chatId
      ? currentDelivery(deliveries(db, meta.chatId).get(key), message.state)
      : null;
    if (
      delivery &&
      ["Queued", "Sending", "Retrying", "Sent"].includes(delivery.status)
    )
      message = {
        ...message,
        text: delivery.text,
        entities: delivery.entities || [],
        url: delivery.url,
      };
    return {
      preview: message,
      delivery,
      receipt: "",
      canSend: false,
      chatTitle: meta.chatTitle || "Checking destination…",
      reason: "Checking current details and sending permission…",
    };
  }
  return {
    details,
    creations,
    deliveries,
    currentDelivery,
    announcementState,
    preview,
    clientPreview,
    entities,
    fragments,
  };
})();
if (typeof module !== "undefined" && module.exports)
  module.exports = HubTelegram;
