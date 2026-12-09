export async function runDispatchBatch(
  routeIds: readonly string[],
  dispatch: (routeId: string) => Promise<boolean>,
): Promise<{ sentCount: number; failedCount: number }> {
  let sentCount = 0;
  for (const routeId of routeIds) {
    try {
      if (await dispatch(routeId)) sentCount += 1;
    } catch {
      // One failed route must not prevent independently ready routes from being attempted.
    }
  }
  return { sentCount, failedCount: routeIds.length - sentCount };
}
