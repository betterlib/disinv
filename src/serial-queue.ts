/** Runs tasks one after another. A failed task rejects its own promise and does not stop the rest. */
export const createSerialQueue = () => {
  let last: Promise<unknown> = Promise.resolve()

  return <Result>(task: () => Promise<Result>) => {
    const result = last.then(task)
    last = result.catch(() => {})
    return result
  }
}
