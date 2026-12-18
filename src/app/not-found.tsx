import Link from "next/link";

export default function NotFoundPage() {
  return (
    <div className="mx-auto max-w-lg rounded-lg border border-slate-200 bg-white p-8 text-center">
      <h1 className="text-lg font-semibold text-slate-900">
        Module Not Registered
      </h1>
      <p className="mt-2 text-sm text-slate-600">
        This workspace route has not been installed in the current step. Return
        to the App Launcher to access active foundation controls.
      </p>
      <Link
        href="/"
        className="mt-5 inline-flex items-center justify-center rounded-lg bg-emerald-700 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-emerald-800"
      >
        Return to App Launcher
      </Link>
    </div>
  );
}
