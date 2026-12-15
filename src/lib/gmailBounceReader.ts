import tls from "tls";

export interface BounceFeedback {
  recipient: string;
  status: "deferred" | "bounced";
  smtpCode: string;
  reason: string;
  rawDiagnostic: string;
  enrollmentId?: string;
  subject?: string;
  date: string;
}

class SimpleImapClient {
  private socket: tls.TLSSocket | null = null;
  private buffer = Buffer.alloc(0);
  private tagCounter = 0;

  async connect(host: string, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({ host, port, rejectUnauthorized: true });
      this.socket = socket;

      const onError = (err: Error) => reject(err);
      socket.once("error", onError);

      const onData = (chunk: Buffer) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        const str = this.buffer.toString("utf8");
        if (str.includes("\r\n")) {
          const idx = str.indexOf("\r\n");
          const greeting = str.slice(0, idx);
          this.buffer = Buffer.from(str.slice(idx + 2), "utf8");
          socket.removeListener("data", onData);
          socket.removeListener("error", onError);
          if (greeting.startsWith("* OK")) {
            resolve();
          } else {
            reject(new Error(`Unexpected IMAP greeting: ${greeting}`));
          }
        }
      };
      socket.on("data", onData);
    });
  }

  async command(cmd: string, timeoutMs = 15000): Promise<string> {
    if (!this.socket) throw new Error("IMAP socket not connected");
    const tag = `A${++this.tagCounter}`;
    const fullCmd = `${tag} ${cmd}\r\n`;

    return new Promise((resolve, reject) => {
      const socket = this.socket!;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`IMAP command timed out: ${cmd.split(" ")[0]}`));
        }
      }, timeoutMs);

      const checkComplete = () => {
        const text = this.buffer.toString("utf8");
        const okPattern = new RegExp(`^${tag} (OK|NO|BAD) (.*)$`, "m");
        const match = text.match(okPattern);
        if (match) {
          const endIdx = text.indexOf(match[0]) + match[0].length;
          // Wait for trailing \r\n if present
          const after = text.slice(endIdx);
          if (!after.includes("\r\n") && after.length === 0) {
            // Still check if \r\n already arrived
          }
          const lineEnd = text.indexOf("\r\n", text.indexOf(match[0]));
          if (lineEnd === -1) return;

          const response = text.slice(0, lineEnd + 2);
          this.buffer = Buffer.from(text.slice(lineEnd + 2), "utf8");
          settled = true;
          cleanup();

          if (match[1] === "OK") {
            resolve(response);
          } else {
            reject(new Error(`IMAP ${match[1]}: ${match[2]}`));
          }
        }
      };

      const onData = (chunk: Buffer) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        checkComplete();
      };

      const onError = (err: Error) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        socket.removeListener("data", onData);
        socket.removeListener("error", onError);
      };

      socket.on("data", onData);
      socket.once("error", onError);
      socket.write(fullCmd);
      checkComplete();
    });
  }

  close() {
    if (this.socket) {
      try {
        this.socket.write(`A${++this.tagCounter} LOGOUT\r\n`);
      } catch {
        // ignore
      }
      this.socket.destroy();
      this.socket = null;
    }
  }
}

function imapQuote(val: string): string {
  return `"${val.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function decodeQuotedPrintable(input: string): string {
  return input
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function decodeMimeWords(input: string): string {
  return input.replace(/=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi, (_, _charset, enc, text) => {
    try {
      if (enc.toUpperCase() === "B") {
        return Buffer.from(text, "base64").toString("utf8");
      }
      if (enc.toUpperCase() === "Q") {
        return decodeQuotedPrintable(text.replace(/_/g, " "));
      }
    } catch {
      // ignore
    }
    return text;
  });
}

function formatImapDate(date: Date): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${date.getUTCDate()}-${months[date.getUTCMonth()]}-${date.getUTCFullYear()}`;
}

function classifyBounceReason(rawText: string, smtpCode: string, isDeferred: boolean): string {
  const lower = rawText.toLowerCase();

  if (lower.includes("over quota") || smtpCode.includes("4.2.2") || smtpCode.startsWith("452")) {
    return `Recipient's Gmail storage is full (${smtpCode || "452 4.2.2"})`;
  }
  if (
    lower.includes("does not exist") ||
    lower.includes("address not found") ||
    lower.includes("user unknown") ||
    lower.includes("no such user") ||
    smtpCode.includes("5.1.1")
  ) {
    return `Email address does not exist (${smtpCode || "550 5.1.1"})`;
  }
  if (lower.includes("receiving mail at a rate") || smtpCode.includes("4.2.1") || smtpCode.startsWith("450")) {
    return `Recipient inbox temporarily rate-limited (${smtpCode || "450 4.2.1"})`;
  }
  if (lower.includes("blocked") || lower.includes("spam") || lower.includes("policy") || smtpCode.includes("5.7.1")) {
    return `Message blocked by recipient server (${smtpCode || "550 5.7.1"})`;
  }
  if (lower.includes("too large") || lower.includes("size limit") || smtpCode.includes("5.3.4")) {
    return `Message or attachment too large (${smtpCode || "552 5.3.4"})`;
  }
  if (lower.includes("domain") && (lower.includes("not found") || lower.includes("couldn't be found"))) {
    return `Recipient email domain does not exist (${smtpCode || "DNS error"})`;
  }
  if (isDeferred) {
    return smtpCode
      ? `Temporary delivery delay (${smtpCode}) — Gmail retrying`
      : "Temporary delivery problem — Gmail retrying";
  }
  return smtpCode ? `Delivery failed (${smtpCode})` : "Delivery failed (bounced)";
}

function parseBounceMessage(rawMessage: string): BounceFeedback | null {
  // Decode quoted-printable sections if present
  const decoded = rawMessage.includes("Content-Transfer-Encoding: quoted-printable")
    ? decodeQuotedPrintable(rawMessage)
    : rawMessage;

  // Extract Date header
  const dateMatch = decoded.match(/^Date:\s*(.+)$/im);
  const parsedDate = dateMatch ? new Date(dateMatch[1].trim()) : new Date();
  const isoDate = isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();

  // Extract Subject header
  const subjectMatch = decoded.match(/^Subject:\s*(.+(?:\r?\n[ \t].+)*)$/im);
  const rawSubject = subjectMatch ? decodeMimeWords(subjectMatch[1].replace(/\r?\n[ \t]+/g, " ").trim()) : "";

  // Extract Enrollment ID like (TCIHS011) from subject or body
  const enrollMatch =
    rawSubject.match(/\(([A-Z]{2,10}\d{2,6})\)/i) ||
    decoded.match(/Official Admission Form\s*-\s*[^(\r\n]+\(([A-Z]{2,10}\d{2,6})\)/i);
  const enrollmentId = enrollMatch ? enrollMatch[1].toUpperCase() : undefined;

  // Extract recipient email
  const recipientMatch =
    decoded.match(/Final-Recipient:\s*(?:rfc822;)?\s*([^\s<>\r\n]+@[^\s<>\r\n]+)/i) ||
    decoded.match(/Original-Recipient:\s*(?:rfc822;)?\s*([^\s<>\r\n]+@[^\s<>\r\n]+)/i) ||
    decoded.match(/X-Failed-Recipients:\s*([^\s,<>\r\n]+@[^\s<>\r\n]+)/i) ||
    decoded.match(/delivering your message to\s+([^\s<>\r\n]+@[^\s<>\r\n]+)/i) ||
    decoded.match(/wasn't delivered to\s+([^\s<>\r\n]+@[^\s<>\r\n]+)/i) ||
    decoded.match(/couldn't be delivered to\s+([^\s<>\r\n]+@[^\s<>\r\n]+)/i);

  if (!recipientMatch) return null;
  const recipient = recipientMatch[1].replace(/[.,;>)]+$/, "").toLowerCase();

  // Determine deferred vs permanent bounce
  const isDeferred =
    /Delivery incomplete/i.test(decoded) ||
    /temporary problem delivering/i.test(decoded) ||
    /will retry for \d+ more hours/i.test(decoded) ||
    /Action:\s*delayed/i.test(decoded);

  // Extract SMTP diagnostic code e.g. 452-4.2.2 or 550 5.1.1
  const diagMatch =
    decoded.match(/Diagnostic-Code:\s*smtp;\s*([^\r\n]+(?:\r?\n[ \t]+[^\r\n]+)*)/i) ||
    decoded.match(/The response(?:\s+from the remote server)? was:\s*\r?\n\s*([^\r\n]+(?:\r?\n[^\r\n]+)?)/i) ||
    decoded.match(/((?:4|5)\d{2}[-\s]\d\.\d\.\d[^\r\n]*)/);

  const rawDiagnostic = diagMatch
    ? diagMatch[1].replace(/\r?\n[ \t]*/g, " ").trim().slice(0, 300)
    : isDeferred
    ? "Temporary problem delivering message; Gmail is retrying."
    : "Permanent delivery failure reported by Mail Delivery Subsystem.";

  const codeMatch = rawDiagnostic.match(/\b((?:4|5)\d{2}[-\s]\d\.\d\.\d)\b/) || decoded.match(/\b((?:4|5)\d{2}[-\s]\d\.\d\.\d)\b/);
  const smtpCode = codeMatch ? codeMatch[1] : "";

  const status: "deferred" | "bounced" =
    isDeferred || smtpCode.startsWith("4") ? "deferred" : "bounced";

  const reason = classifyBounceReason(`${rawDiagnostic} ${decoded.slice(0, 2000)}`, smtpCode, status === "deferred");

  return {
    recipient,
    status,
    smtpCode,
    reason,
    rawDiagnostic,
    enrollmentId,
    subject: rawSubject || undefined,
    date: isoDate,
  };
}

export async function fetchGmailBounces(daysBack = 14, maxMessages = 30): Promise<BounceFeedback[]> {
  const user = process.env.EMAIL_FROM || "trustcareinstitute03@gmail.com";
  const pass = process.env.SMTP_PASSWORD || process.env.GMAIL_APP_PASSWORD;

  if (!pass) {
    throw new Error("Gmail SMTP/IMAP password is not configured.");
  }

  const client = new SimpleImapClient();
  try {
    await client.connect("imap.gmail.com", 993);
    await client.command(`LOGIN ${imapQuote(user)} ${imapQuote(pass)}`);

    try {
      await client.command(`EXAMINE "[Gmail]/All Mail"`);
    } catch {
      await client.command(`EXAMINE INBOX`);
    }

    const sinceDate = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);
    const searchRes = await client.command(
      `SEARCH SINCE ${formatImapDate(sinceDate)} FROM "mailer-daemon@googlemail.com"`
    );

    const searchLine = searchRes.split("\r\n").find((l) => l.startsWith("* SEARCH"));
    if (!searchLine) return [];

    const ids = searchLine
      .replace("* SEARCH", "")
      .trim()
      .split(/\s+/)
      .filter((id) => /^\d+$/.test(id));

    if (ids.length === 0) return [];

    // Take the most recent `maxMessages` IDs
    const recentIds = ids.slice(-maxMessages);
    const bounces: BounceFeedback[] = [];

    for (const id of recentIds) {
      try {
        const fetchRes = await client.command(`FETCH ${id} (BODY.PEEK[])`);
        const parsed = parseBounceMessage(fetchRes);
        if (parsed) {
          bounces.push(parsed);
        }
      } catch (e) {
        console.warn(`[gmailBounceReader] Failed to fetch/parse message ${id}:`, e);
      }
    }

    // Sort newest first
    bounces.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    return bounces;
  } finally {
    client.close();
  }
}
