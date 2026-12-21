export type InteractionType = "reply" | "like" | "repost" | "mention";

export interface Interaction {
  type: InteractionType;
  target: string;
  url: string | null;
  author: { name: string | null; url: string | null; photo: string | null };
  content: { html: string; text: string } | null;
  published: string | null;
  /** The note a mention answers, when it is a reply to someone else's reply: lets the site thread it. */
  reply_to?: string | null;
}

/** Where interactions go: the webmentions service's internal API. */
export interface WebmentionsSink {
  put(key: string, interaction: Interaction): Promise<void>;
  delete(key: string): Promise<void>;
}
export class WebmentionsClient implements WebmentionsSink {
  constructor(private readonly baseUrl: string, private readonly token: string) {}

  private async send(method: "PUT" | "DELETE", key: string, body?: unknown): Promise<void> {
    const res = await fetch(`${this.baseUrl}/interactions/${encodeURIComponent(key)}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`webmentions ${method} ${key}: HTTP ${res.status}`);
  }

  put(key: string, interaction: Interaction) { return this.send("PUT", key, interaction); }
  delete(key: string) { return this.send("DELETE", key); }
}
