/** A contact as the event record needs one: who they are, never how to write to them. No imports, on purpose. */
export interface ContactLite {
  _id: string;
  name?: string;
  role?: string;
}
