/** Copies text — also where the clipboard API is missing (the Studio opened over plain http in a home network). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* not allowed or not there */
  }
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
  // inside an open dialog the page behind it cannot take the focus
  (document.querySelector('.modal') ?? document.body).appendChild(field);
  field.select();
  field.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    /* no */
  }
  field.remove();
  return ok;
}
