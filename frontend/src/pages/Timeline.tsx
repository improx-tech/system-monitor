import React, { useEffect, useRef, useState } from 'react';
import { api } from '../services/api';
import { Employee, TimelineInterval } from '../types';
import { ActivityTimelineView } from '../components/ScrinTimelineView';
import { formatHoursToTime, getTodayLocalDateString } from '../utils/format';
import { getStoredEmployeeId, setStoredEmployeeId } from '../utils/selection';
import {
  Clock,
  LogIn,
  LogOut,
  CheckCircle2,
  Coffee,
  RefreshCw,
  Users,
  Calendar
} from 'lucide-react';

export const Timeline: React.FC = () => {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [selectedUserId, setSelectedUserId] = useState<string>(getStoredEmployeeId());
  const [selectedDate, setSelectedDate] = useState<string>(getTodayLocalDateString());
  const [timelineData, setTimelineData] = useState<{
    date?: string;
    user: any;
    attendance: any;
    intervals: TimelineInterval[];
    activityBlocks: any[];
    screenshots: any[];
  } | null>(null);
  const [loading, setLoading] = useState(true);

  const timelineRequestIdRef = useRef(0);
  const timelineAbortRef = useRef<AbortController | null>(null);
  const selectedKeyRef = useRef({ userId: selectedUserId, date: selectedDate });
  selectedKeyRef.current = { userId: selectedUserId, date: selectedDate };

  useEffect(() => {
    api.get('/admin/employees').then((res) => {
      const list = res.data.employees || [];
      setEmployees(list);
      const storedId = getStoredEmployeeId();
      if (storedId && list.some((e: any) => e.id === storedId)) {
        setSelectedUserId(storedId);
      } else if (list.length > 0 && !selectedUserId) {
        setSelectedUserId(list[0].id);
        setStoredEmployeeId(list[0].id);
      }
    });
  }, []);

  const fetchTimeline = async (
    targetUserId: string = selectedUserId,
    targetDate: string = selectedDate
  ) => {
    if (!targetUserId) {
      setTimelineData(null);
      setLoading(false);
      return;
    }

    timelineAbortRef.current?.abort();
    const controller = new AbortController();
    timelineAbortRef.current = controller;
    const requestSeq = ++timelineRequestIdRef.current;

    try {
      const res = await api.get('/admin/timeline', {
        params: { userId: targetUserId, date: targetDate },
        signal: controller.signal
      });

      if (
        requestSeq !== timelineRequestIdRef.current ||
        selectedKeyRef.current.userId !== targetUserId ||
        selectedKeyRef.current.date !== targetDate ||
        (res.data?.user?.id && res.data.user.id !== targetUserId)
      ) {
        return;
      }

      setTimelineData(res.data);
    } catch (err: any) {
      if (err?.name === 'CanceledError' || err?.name === 'AbortError' || err?.code === 'ERR_CANCELED') {
        return;
      }
      console.error('Failed to fetch timeline', err);
    } finally {
      if (requestSeq === timelineRequestIdRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    setTimelineData((prev) => (prev?.user?.id === selectedUserId ? prev : null));
    fetchTimeline(selectedUserId, selectedDate);
    const interval = setInterval(() => {
      fetchTimeline(selectedUserId, selectedDate);
    }, 10000);
    return () => {
      clearInterval(interval);
      timelineAbortRef.current?.abort();
    };
  }, [selectedUserId, selectedDate]);

  const selectedEmployee = employees.find((e) => e.id === selectedUserId);
  const activeTimeline =
    timelineData && timelineData.user?.id === selectedUserId ? timelineData : null;

  return (
    <div className="space-y-6 animate-fade-in">
      {/* Header & Employee Selector */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Clock className="w-6 h-6 text-sky-600" />
            <h1 className="text-2xl font-black text-slate-900 tracking-tight">Team 24-Hour Timeline</h1>
          </div>
          <p className="text-xs text-slate-500 mt-1 font-medium">
            Granular step-by-step activity timeline, task logs, and embedded desktop screenshot inspection
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 bg-white border border-slate-200 rounded-xl px-3 py-1.5 shadow-xs">
            <Users className="w-4 h-4 text-slate-400" />
            <select
              value={selectedUserId}
              onChange={(e) => {
                setSelectedUserId(e.target.value);
                setStoredEmployeeId(e.target.value);
              }}
              className="bg-transparent border-none text-xs font-bold text-slate-800 focus:outline-none"
            >
              {employees.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name} ({e.department || 'Employee'})
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-2 bg-white border border-slate-200 rounded-xl px-3 py-1.5 shadow-xs">
            <Calendar className="w-4 h-4 text-slate-400" />
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="bg-transparent border-none text-xs font-bold text-slate-800 focus:outline-none"
            />
          </div>

          <button
            onClick={() => fetchTimeline()}
            className="p-2.5 bg-white hover:bg-slate-50 border border-slate-200 text-slate-600 hover:text-slate-900 rounded-xl transition-colors shadow-xs"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </div>

      {loading || !activeTimeline ? (
        <div className="flex items-center justify-center min-h-[40vh]">
          <div className="w-8 h-8 border-4 border-sky-500 border-t-transparent rounded-full animate-spin" />
        </div>
      ) : (
        <>
          {/* Attendance Overview Strip */}
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
            <div className="p-4 bg-white border border-slate-200 rounded-2xl flex items-center gap-3 shadow-xs">
              <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-center text-emerald-600">
                <LogIn className="w-5 h-5" />
              </div>
              <div>
                <p className="text-[10px] uppercase font-bold text-slate-400">Clock In</p>
                <p className="text-sm font-black text-slate-900">
                  {activeTimeline.attendance?.clockInAt
                    ? new Date(activeTimeline.attendance.clockInAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                    : 'Not Recorded'}
                </p>
              </div>
            </div>

            <div className="p-4 bg-white border border-slate-200 rounded-2xl flex items-center gap-3 shadow-xs">
              <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-200 flex items-center justify-center text-rose-600">
                <LogOut className="w-5 h-5" />
              </div>
              <div>
                <p className="text-[10px] uppercase font-bold text-slate-400">Clock Out</p>
                <p className="text-sm font-black text-slate-900">
                  {selectedEmployee?.status === 'ONLINE' || (selectedEmployee?.status as string) === 'WORKING' || selectedEmployee?.status === 'PAUSED'
                    ? 'Active / Working'
                    : activeTimeline.attendance?.clockOutAt
                    ? new Date(activeTimeline.attendance.clockOutAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                    : 'Active / Working'}
                </p>
              </div>
            </div>

            <div className="p-4 bg-white border border-slate-200 rounded-2xl flex items-center gap-3 shadow-xs">
              <div className="w-10 h-10 rounded-xl bg-sky-50 border border-sky-200 flex items-center justify-center text-sky-600">
                <CheckCircle2 className="w-5 h-5" />
              </div>
              <div>
                <p className="text-[10px] uppercase font-bold text-slate-400">Active Software Time</p>
                <p className="text-sm font-black text-slate-900">
                  {formatHoursToTime((activeTimeline.attendance?.totalActiveSeconds || 0) / 3600)}
                </p>
              </div>
            </div>

            <div className="p-4 bg-white border border-slate-200 rounded-2xl flex items-center gap-3 shadow-xs">
              <div className="w-10 h-10 rounded-xl bg-amber-50 border border-amber-200 flex items-center justify-center text-amber-600">
                <Coffee className="w-5 h-5" />
              </div>
              <div>
                <p className="text-[10px] uppercase font-bold text-slate-400">Break & Idle Time</p>
                <p className="text-sm font-black text-slate-900">
                  {formatHoursToTime(
                    ((activeTimeline.attendance?.combinedBreakSeconds !== undefined
                      ? activeTimeline.attendance.combinedBreakSeconds
                      : (activeTimeline.attendance?.totalIdleSeconds || 0) + ((activeTimeline.attendance as any)?.manualPauseSeconds || 0))) / 3600
                  )}
                </p>
              </div>
            </div>
          </div>

          {/* 24-Hour Interactive Timeline with Scrubber and Embedded Thumbnails */}
          <ActivityTimelineView
            user={
              selectedEmployee || {
                id: selectedUserId,
                name: activeTimeline.user?.name || 'Employee',
                email: activeTimeline.user?.email || '',
                currentTask: activeTimeline.user?.currentTask
              }
            }
            date={activeTimeline?.date || selectedDate}
            attendance={activeTimeline.attendance}
            intervals={activeTimeline.intervals || []}
            activityBlocks={activeTimeline.activityBlocks || []}
            onRefresh={() => fetchTimeline()}
            isAdmin={true}
          />
        </>
      )}
    </div>
  );
};