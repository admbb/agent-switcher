interface AccountLabelFields {
  id: string;
  remark?: string | null;
  name?: string | null;
  displayName?: string | null;
  nickname?: string | null;
  login?: string | null;
  email?: string | null;
  uid?: string | null;
}

// Compact display only. Keep the original identity for search and switching.
export function compactAccountLabel(account: AccountLabelFields): string {
  const remark = account.remark?.trim();
  if (remark) return remark;
  const label = account.name?.trim() || account.displayName?.trim() ||
    account.nickname?.trim() || account.login?.trim() || account.email?.trim() ||
    account.uid?.trim() || account.id;
  return label.replace(/^([^@\s]+)@[^@\s]+\.[^@\s]+$/, "$1");
}
