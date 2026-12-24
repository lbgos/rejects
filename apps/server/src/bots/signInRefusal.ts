const TELEGRAM = "telegram.org";
export const isTelegram = (host: string) => host === TELEGRAM || host.endsWith(`.${TELEGRAM}`);

/**
 * An account's browser holds the user's whole session there, so on these sites a bot could answer
 * its own cards: this app, the sign-in page in front of it, and Telegram, which carries the cards'
 * buttons. An account also covers a site's subdomains, so a parent domain is refused with them.
 */
export const signInRefusal = (
  site: string,
  appHosts: ReadonlyArray<string>,
): string | undefined => {
  // Cookies ignore the port.
  const host = site.split(":")[0] ?? site;
  if (isTelegram(host))
    return `Bots get no sign-in on ${host}: Telegram also carries the user's own approvals. Tell the user; do not ask for it again.`;
  return appHosts.some((own) => own === host || own.endsWith(`.${host}`))
    ? `Bots get no sign-in on ${host}: this app, or the sign-in page in front of it, is there. Tell the user; do not ask for it again.`
    : undefined;
};
