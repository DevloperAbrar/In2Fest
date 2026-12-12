import React, { useEffect, useState } from "react";
import { useVenue } from "../../../context/VenueContext.jsx";
import { inquiryService } from "../../../services/inquiryService";
import Modal from "../../../components/common/Modal";
import Input from "../../../components/common/Input";
import Button from "../../../components/common/Button";
import { showSuccess, showError } from "../../../components/common/Toast";

const EMPTY = { customer_name: "", phone: "", email: "", event_type: "", event_date: "", guest_count: "", message: "" };

export default function AddLeadModal({ isOpen, onClose, onCreated }) {
  const { venue } = useVenue();
  const [form, setForm] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setForm(EMPTY);
      setErrors({});
    }
  }, [isOpen]);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const validate = () => {
    const next = {};
    if (!form.customer_name.trim()) next.customer_name = "Name is required";
    if (!/^\d{10}$/.test(form.phone.replace(/\D/g, "").slice(-10)) || form.phone.replace(/\D/g, "").length < 10) {
      next.phone = "Enter a valid 10-digit phone number";
    }
    if (form.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) next.email = "Enter a valid email";
    if (form.guest_count !== "" && (!Number.isInteger(Number(form.guest_count)) || Number(form.guest_count) < 1)) {
      next.guest_count = "Enter a valid number";
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const save = async () => {
    if (!venue || saving || !validate()) return;
    setSaving(true);
    try {
      await inquiryService.createManual(venue.id, {
        customer_name: form.customer_name.trim(),
        phone: form.phone,
        email: form.email.trim(),
        event_type: form.event_type.trim(),
        event_date: form.event_date,
        guest_count: form.guest_count,
        message: form.message.trim()
      });
      showSuccess("Lead added");
      onCreated && onCreated();
      onClose();
    } catch (err) {
      showError(err.response?.data?.message || "Failed to add lead");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Add new lead" size="md">
      <div className="space-y-3">
        <Input label="Name *" placeholder="Customer name" maxLength={100} value={form.customer_name} onChange={set("customer_name")} error={errors.customer_name} />
        <Input label="Phone *" type="tel" inputMode="numeric" placeholder="10-digit mobile number" maxLength={13} value={form.phone} onChange={set("phone")} error={errors.phone} />
        <Input label="Email (optional)" type="email" placeholder="name@example.com" maxLength={120} value={form.email} onChange={set("email")} error={errors.email} />
        <Input label="Interested in (optional)" placeholder="e.g. Membership enquiry" maxLength={100} value={form.event_type} onChange={set("event_type")} />
        <div className="grid grid-cols-2 gap-3">
          <Input label="Preferred date (optional)" type="date" value={form.event_date} onChange={set("event_date")} />
          <Input label="People (optional)" type="number" min="1" placeholder="1" value={form.guest_count} onChange={set("guest_count")} error={errors.guest_count} />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Message (optional)</label>
          <textarea
            rows={3}
            maxLength={1000}
            value={form.message}
            onChange={set("message")}
            placeholder="What did the customer ask for?"
            className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
          />
        </div>
      </div>
      <div className="flex justify-end gap-3 mt-5">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={save} loading={saving}>Add lead</Button>
      </div>
    </Modal>
  );
}