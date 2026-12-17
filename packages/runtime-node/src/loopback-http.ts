import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { errorStatus, type ErrorCode, type Scope } from "@qbase/core/daemon-protocol";
import type { DaemonExecRequest, DaemonExecResult } from "./daemon.js";

export type HttpOp = "http.ensure" | "http.issue_ticket" | "http.issue_session" | "registry.changed";
type Session = { id: string; scope: Scope; close: Set<() => void> };
const secret = () => randomBytes(32).toString("hex");

class Credentials {
  sessions = new Map<string, Session>();
  tickets = new Map<string, { expires: number; scope: Scope }>();
  issued: number[] = [];

  revoke(token: string) {
    const session = this.sessions.get(token);
    this.sessions.delete(token);
    session?.close.forEach(close => close());
  }

  session(scope: Scope) {
    if (this.sessions.size >= 32) this.revoke(this.sessions.keys().next().value!);
    const session_token = secret();
    this.sessions.set(session_token, { id: randomUUID(), scope, close: new Set() });
    return { session_token, scope };
  }

  ticket(scope: Scope) {
    const now = Date.now();
    this.issued = this.issued.filter(t => now - t < 60000);
    if (this.issued.length >= 64 || this.tickets.size >= 32) throw Error("Ticket limit");
    this.issued.push(now);
    const ticket = secret();
    this.tickets.set(ticket, { scope, expires: now + 45000 });
    return { ticket, scope };
  }

  exchange(ticket: string) {
    const grant = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (grant && grant.expires > Date.now()) return this.session(grant.scope);
  }
}

export interface DaemonRequestContext {
  health(): Record<string, unknown>;
  execute(req: DaemonExecRequest, owner: string): Promise<DaemonExecResult>;
  outcome(key: string): unknown;
  credentials: Credentials;
}

function fail(code: ErrorCode) {
  return Response.json({ ok: false, code, error: code }, { status: errorStatus[code] });
}

async function application(request: Request, context: DaemonRequestContext): Promise<Response> {
  if (request.method === "GET" && new URL(request.url).pathname === "/v1/health")
    return Response.json({ ok: true, exitCode: 0, data: { instance_id: context.health().instance_id } });
  return fail("NOT_FOUND");
}

export class Loopback {
  state: "off" | "starting" | "listening" | "draining" | "closed" = "off";
  private server?: Server;
  private starting?: Promise<string>;
  private origin = "";
  private active = 0;
  private credentials = new Credentials();
  private cleanup?: NodeJS.Timeout;
  constructor(private context: Omit<DaemonRequestContext,"credentials">, private publish: (origin: string) => void) {}

  async issue(op: HttpOp, scope: Scope) {
    if (this.state === "off") {
      this.state = "starting";
      this.starting = this.start();
    }
    const origin = await this.starting;
    if (!origin || this.state !== "listening") throw Error("Unavailable");
    const grant = op === "http.issue_ticket" ? this.credentials.ticket(scope)
      : op === "http.issue_session" ? this.credentials.session(scope) : {};
    return { origin, ...grant };
  }

  private async start() {
    const server = this.server = createServer({maxHeaderSize: 8192, requestTimeout: 15000}, (req,res) => {
      void this.respond(req,res).catch(() => res.destroy());
    });
    server.maxConnections = 64;
    try {
      await new Promise<void>((resolve,reject) => {
        server.once("error", reject);
        server.listen(0,"127.0.0.1",resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string" || this.state !== "starting") throw Error("Unavailable");
      this.origin = "http://127.0.0.1:" + address.port;
      this.publish(this.origin);
      this.state = "listening";
      this.cleanup = setInterval(() => {
        for (const [key,t] of this.credentials.tickets) if (t.expires <= Date.now()) this.credentials.tickets.delete(key);
      },5000);
      return this.origin;
    } catch (err) {
      server.close();
      server.closeAllConnections();
      if (this.state === "starting") this.state = "off";
      throw err;
    }
  }

  private async respond(req: IncomingMessage,res: ServerResponse) {
    const abort = new AbortController();
    res.once("close", () => { if (!res.writableFinished) abort.abort(); });
    const signal = req.signal ? AbortSignal.any([req.signal,abort.signal]) : abort.signal;
    const { host, origin, authorization } = req.headersDistinct;
    this.active++;
    try {
      let response: Response;
      if (this.state !== "listening") response = fail("DRAINING");
      else if (this.active > 48) response = fail("LIMIT");
      else if (host?.length !== 1 || "http://" + host[0] !== this.origin ||
        (origin && (origin.length !== 1 || origin[0] !== this.origin)) ||
        (authorization && authorization.length !== 1) || !/^\/(?!\/)/.test(req.url!)) response = fail("FORBIDDEN");
      else {
        const init = { method: req.method!, signal, headers: req.headers as Record<string,string>,
          ...(req.method === "POST" ? {body: Readable.toWeb(req) as unknown as ReadableStream<Uint8Array<ArrayBuffer>>, duplex: "half" as const} : {}) };
        const request = new Request(this.origin + req.url,init);
        response = await application(request,{...this.context, credentials: this.credentials});
      }
      response.headers.forEach((value,key) => res.setHeader(key,value));
      res.setHeader("Cache-Control","no-store");
      res.statusCode = response.status;
      if (response.body) await pipeline(Readable.fromWeb(response.body as unknown as Parameters<typeof Readable.fromWeb>[0]),res,{signal});
      else res.end();
    } finally { this.active--; }
  }

  drain() {
    if (this.state === "draining" || this.state === "closed") return;
    this.state = "draining";
    this.server?.close();
    clearInterval(this.cleanup);
    this.credentials.tickets.clear();
    for (const token of this.credentials.sessions.keys()) this.credentials.revoke(token);
  }

  async finish() {
    await this.starting?.catch(() => {});
    this.server?.closeAllConnections();
    this.state = "closed";
  }
}
