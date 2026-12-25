/** Whether some text is a Fabric item's or workspace's id, which says nothing to people. */
export const isItemId = (text: string): boolean =>
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text)
