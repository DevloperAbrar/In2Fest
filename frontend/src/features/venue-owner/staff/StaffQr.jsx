import React, { useEffect, useState } from "react";
import { Download, Copy, RefreshCw, Plus, Trash2 } from "lucide-react";
import { useVenue } from "../../../context/VenueContext.jsx";
import { useFetch } from "../../../hooks/useFetch";
import { staffService } from "../../../services/staffService";
import Button from "../../../components/common/Button";
import Card from "../../../components/common/Card";
import Input from "../../../components/common/Input";
import Loader from "../../../components/common/Loader";
import ConfirmDialog from "../../../components/common/ConfirmDialog";
import { showSuccess, showError } from "../../../components/common/Toast";
import { errMsg, fmtDate, downloadBlob, copyText } from "../gym/gymShared.jsx";
import { StaffPage } from "./staffShared.jsx";

const pick = (d) => ({ qr_enabled: !!d.qr_enabled, require_phone: !!d.require_phone, auto_absent: !!d.auto_absent, holidays: d.holidays || [] });

function Toggle({ on, onChange, label, hint }) {
  return (
    <label className="flex items-start gap-3 py-2 cursor-pointer">
      <input type="checkbox" className="mt-1 w-5 h-5 shrink-0 accent-primary-600" checked={on} onChange={(e) => onChange(e.target.checked)} />
      <span className="min-w-0">
        <span className="block text-sm font-semibold text-navy-900">{label}</span>
        {hint && <span className="block text-xs text-navy-400">{hint}</span>}
      </span>
    </label>
  );
}

export default function StaffQr() {
  const { venue } = useVenue();
  const vid = venue?.id;
  const { data, loading, refetch } = useFetch(vid ? `/venues/${vid}/staff/qr/settings` : null, { skip: !vid });
  const { data: staff } = useFetch(vid ? `/venues/${vid}/staff?status=active` : null, { skip: !vid });
  const [f, setF] = useState(null);
  const [qr, setQr] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmNew, setConfirmNew] = useState(false);
  const [hol, setHol] = useState({ date: "", name: "" });

  useEffect(() => { if (data) setF(pick(data)); }, [data]);

  // The QR picture needs the login, so it is fetched as a file.
  const qrKey = data?.checkin_url;
  useEffect(() => {
    if (!qrKey || !vid) return undefined;
    let off = false;
    let url = "";
    staffService.qrBlob(vid, "/image").then((r) => { if (!off) { url = URL.createObjectURL(r.data); setQr(url); } }).catch(() => {});
    return () => { off = true; if (url) URL.revokeObjectURL(url); };
  }, [vid, qrKey]);

  if (loading || !data || !f) return <StaffPage title="Staff QR attendance"><Loader /></StaffPage>;

  const dirty = JSON.stringify(f) !== JSON.stringify(pick(data));
  const addHoliday = () => {
    if (!hol.date) return;
    setF((s) => ({ ...s, holidays: [...s.holidays.filter((h) => h.date !== hol.date), { date: hol.date, name: hol.name.trim() }].sort((a, b) => a.date.localeCompare(b.date)) }));
    setHol({ date: "", name: "" });
  };

  const save = async () => {
    setBusy(true);
    try { await staffService.saveQrSettings(vid, f); showSuccess("Saved"); refetch(); }
    catch (e) { showError(errMsg(e)); } finally { setBusy(false); }
  };
  const poster = async () => {
    try { downloadBlob((await staffService.qrBlob(vid, "/poster.pdf")).data, "staff-attendance-qr-poster.pdf"); } catch { showError("Could not download the poster"); }
  };
  const png = async () => {
    try { downloadBlob((await staffService.qrBlob(vid, "/image", { download: 1 })).data, "staff-attendance-qr.png"); } catch { showError("Could not download the QR"); }
  };
  const copy = async () => ((await copyText(data.checkin_url)) ? showSuccess("Link copied") : showError("Could not copy"));
  const regenerate = async () => {
    setBusy(true);
    try { await staffService.regenerateQr(vid); setConfirmNew(false); showSuccess("New QR created. Print the new poster."); refetch(); }
    catch (e) { showError(errMsg(e)); } finally { setBusy(false); }
  };

  return (
    <StaffPage title="Staff QR attendance" subtitle="Staff scan the QR, attendance and salary are calculated automatically">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 min-w-0">
        <Card title="Your staff attendance QR" className="min-w-0">
          <div className="flex flex-col items-center">
            {qr ? <img src={qr} alt="Staff attendance QR code" className="w-56 h-56 max-w-full border rounded-2xl p-2 bg-white" /> : <div className="w-56 h-56 flex items-center justify-center"><Loader /></div>}
            <div className="flex flex-wrap justify-center gap-2 mt-4 w-full">
              <Button className="w-full md:w-auto" onClick={poster}><Download size={15} /> Download poster (PDF)</Button>
              <Button variant="outline" className="flex-1 md:flex-none" onClick={png}>QR image</Button>
              <Button variant="outline" className="flex-1 md:flex-none" onClick={copy}><Copy size={14} /> Copy link</Button>
            </div>
          </div>
          <ol className="text-sm text-navy-700 space-y-1.5 mt-4 list-decimal pl-5">
            <li>Print the poster and stick it where your staff come in.</li>
            <li>Staff scan it with the phone camera.</li>
            <li>They type their <b>Staff ID</b> (example S001) and the last 4 digits of their mobile, then tap <b>Mark Attendance</b>.</li>
          </ol>
          <p className="text-xs text-navy-400 mt-3">Leave, Half day, Paid leave or Holiday that you set yourself is never changed by a scan. A scan on a weekly off does not change the salary.</p>
          <button onClick={() => setConfirmNew(true)} className="mt-3 text-xs text-red-600 flex items-center gap-1"><RefreshCw size={12} /> Create a new QR (old poster stops working)</button>
        </Card>

        <div className="space-y-3 min-w-0">
          <Card title="QR rules" className="min-w-0">
            <Toggle on={f.qr_enabled} onChange={(v) => setF((s) => ({ ...s, qr_enabled: v, auto_absent: v ? s.auto_absent : false }))} label="QR attendance is ON" hint="Switch off to stop staff from marking attendance themselves." />
            <Toggle on={f.require_phone} onChange={(v) => setF((s) => ({ ...s, require_phone: v }))} label="Also ask last 4 digits of mobile" hint="Safer: stops a friend from marking attendance with your Staff ID." />
            <Toggle on={f.auto_absent} onChange={(v) => setF((s) => ({ ...s, auto_absent: v }))} label="Automatic leave (fully automatic salary)"
              hint="A working day with no scan and no mark counts as leave. Free leave days, deduction per day, bonus and advance work as before. Today is never judged, only past days." />
            {data.auto_absent && data.auto_absent_from && <p className="text-xs text-navy-500 mt-1">Automatic leave counts from <b>{fmtDate(data.auto_absent_from)}</b>. Earlier days are not changed.</p>}
            {!data.auto_absent && f.auto_absent && <p className="text-xs text-navy-500 mt-1">After you save, automatic leave starts from tomorrow. Earlier days are not changed.</p>}
          </Card>

          <Card title="Festival / holiday off (paid)" className="min-w-0">
            <div className="grid grid-cols-2 md:grid-cols-5 gap-2 items-end mb-3">
              <div className="col-span-2 min-w-0"><Input label="Date" type="date" value={hol.date} onChange={(e) => setHol((s) => ({ ...s, date: e.target.value }))} /></div>
              <div className="col-span-2 min-w-0"><Input label="Name (optional)" placeholder="Diwali" maxLength={60} value={hol.name} onChange={(e) => setHol((s) => ({ ...s, name: e.target.value }))} /></div>
              <Button className="col-span-2 md:col-span-1" onClick={addHoliday} disabled={!hol.date}><Plus size={15} /> Add</Button>
            </div>
            {f.holidays.length === 0 ? <p className="text-sm text-gray-400">No holidays added. Add the days your business is closed so nobody gets automatic leave.</p> : f.holidays.map((h) => (
              <div key={h.date} className="py-2 flex items-center justify-between gap-2 border-b last:border-0 text-sm">
                <span className="min-w-0"><b>{fmtDate(h.date)}</b> {h.name && <span className="text-gray-500">· {h.name}</span>}</span>
                <button onClick={() => setF((s) => ({ ...s, holidays: s.holidays.filter((x) => x.date !== h.date) }))} className="p-2 md:p-1 shrink-0 text-gray-400 hover:text-red-600" aria-label="Remove"><Trash2 size={15} /></button>
              </div>
            ))}
          </Card>

          <Button className="w-full" onClick={save} loading={busy} disabled={!dirty}>Save settings</Button>
        </div>
      </div>

      <Card title="Staff IDs (share with your team)" className="mt-3">
        {!staff?.length ? <p className="text-sm text-gray-400">No staff yet. Add staff from the Staff tab.</p> : (
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-x-4">
            {staff.map((s) => (
              <div key={s.id} className="py-2 flex items-center justify-between gap-2 border-b text-sm">
                <span className="min-w-0 truncate">{s.name}</span>
                <b className="shrink-0 tracking-wide text-navy-900">{s.staff_code}</b>
              </div>
            ))}
          </div>
        )}
      </Card>

      <ConfirmDialog isOpen={confirmNew} onClose={() => setConfirmNew(false)} title="Create a new QR?" confirmText="Create new QR" loading={busy}
        message="The old poster will stop working immediately. You must print and stick the new poster." onConfirm={regenerate} />
    </StaffPage>
  );
}