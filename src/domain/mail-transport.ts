/** M11: how mail is fetched (MAIL_TRANSPORT). Its own file: config, domain and inbox all need it. */
export const MAIL_TRANSPORTS = ['imap', 'gmail_api'] as const;
export type MailTransportName = (typeof MAIL_TRANSPORTS)[number];
