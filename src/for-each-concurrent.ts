/** Runs `task` for every item with at most `limit` running at once. */
export const forEachConcurrent = async <Item>(
  items: Iterable<Item>,
  limit: number,
  task: (item: Item) => Promise<unknown>,
) => {
  const queue = [...items].values()
  const worker = async () => {
    for (const item of queue) await task(item)
  }
  await Promise.all(Array.from({ length: limit }, worker))
}
