export default function AppsLoading() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading module workspace"
      className="space-y-6 animate-pulse"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-2">
          <div className="h-4 w-36 rounded bg-slate-200" />
          <div className="h-7 w-72 rounded bg-slate-200" />
        </div>
        <div className="flex gap-2">
          <div className="h-9 w-28 rounded-md bg-slate-200" />
          <div className="h-9 w-32 rounded-md bg-slate-200" />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <div
            key={idx}
            className="rounded-lg border border-slate-200 bg-white p-4 space-y-2.5"
          >
            <div className="h-3.5 w-24 rounded bg-slate-200" />
            <div className="h-6 w-32 rounded bg-slate-200" />
            <div className="h-3 w-20 rounded bg-slate-100" />
          </div>
        ))}
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex gap-2 border-b border-slate-100 pb-3">
          <div className="h-8 w-28 rounded-md bg-slate-200" />
          <div className="h-8 w-28 rounded-md bg-slate-100" />
          <div className="h-8 w-28 rounded-md bg-slate-100" />
        </div>
        <div className="space-y-3">
          {[0, 1, 2, 3, 4].map((row) => (
            <div key={row} className="h-10 w-full rounded bg-slate-100" />
          ))}
        </div>
      </div>
    </div>
  );
}
