import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useLocation, useNavigate } from '../router';
import { ApiError, isAccessDeniedError } from '../services/apiClient';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  Grid,
  IconButton,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
  useMediaQuery,
} from '@mui/material';
import {
  Add,
  ArchiveOutlined,
  BlockOutlined,
  FileUploadOutlined,
  Groups2Outlined,
  KeyboardArrowDown,
  MoreHoriz,
} from '@mui/icons-material';
import { alpha, useTheme } from '@mui/material/styles';
import { CircleMarker, MapContainer, Polyline } from 'react-leaflet';
import { FleetBasemap } from '../components/maps/FleetBasemap';
import 'leaflet/dist/leaflet.css';
import './jobs-workspace.css';
import { jobLane, jobAttentionLabel, type JobLane } from './jobsBoard';
import { readImportCoordinate } from './jobsImportCoordinates';
import JobCargoPanel from './jobs/JobCargoPanel';
import { StatusPill, type StatusPillTone } from '../components/StatusPill';
import { SurfacePanel } from '../components/SurfacePanel';
import LoadingState from '../components/ui/LoadingState';
import { trovanMapLayers } from '../components/maps/mapPresentation';
import type { CustomerRecord } from '../services/customersApi';
import { useCustomersQuery } from '../services/customersApi';
import { useDriversQuery, useVehiclesQuery } from '../services/fleetApi';
import {
  useCreateJobMutation,
  useJobsQuery,
  useUpdateJobMutation,
} from '../services/jobsApi';
import type { JobRecord } from '../services/api.types';
import { getErrorMessage, isRecord } from '../services/api.types';
import {
  MAX_JOBS_PER_IMPORT,
  evaluateVehicleLoadFit,
  unwrapApiData,
  type PalletLoadUnit,
} from '@shared/contracts';
import { usePlannerQuery } from '../services/plannerApi';
import { trovanColors } from '../theme/designTokens';
import {
  formatJobEta,
  formatJobWindow,
  formatPersonName,
  formatVehicleName,
  getJobDriver,
  getJobRoute,
  getJobVehicle,
} from './jobs/jobPresentation';

type FilterKey = 'all' | 'today' | 'unassigned' | 'high' | 'completed';
type StatusFilter = 'all' | 'pending' | 'assigned' | 'in_progress' | 'completed';
type PriorityFilter = 'all' | 'low' | 'normal' | 'high' | 'urgent';
type AssignmentFilter = 'all' | 'assigned' | 'unassigned';
type ServiceTypeFilter = 'all' | 'delivery' | 'special';
type TimeWindowFilter = 'all' | 'set' | 'missing';
type OperationalJobLane = Exclude<JobLane, 'closed'>;

const BOARD_LANES: ReadonlyArray<{
  id: OperationalJobLane;
  title: string;
  description: string;
}> = [
  { id: 'needs', title: 'Needs details', description: 'Jobs with missing information or readiness checks.' },
  { id: 'ready', title: 'Ready to plan', description: 'Ready for route planning review.' },
  { id: 'assigned', title: 'Assigned', description: 'On a route or in progress. Check the driver below.' },
];

type SavedViewRecord = {
  id: string;
  name: string;
  createdAt: string;
  params: {
    filter: FilterKey;
    q: string;
    status: StatusFilter;
    priority: PriorityFilter;
    assignment: AssignmentFilter;
  };
};

type ImportCandidate = {
  customerId?: string;
  customerName: string;
  deliveryAddress: string;
  pickupAddress?: string;
  deliveryLocation?: { lat: number; lng: number };
  pickupLocation?: { lat: number; lng: number };
  priority: 'low' | 'normal' | 'high' | 'urgent';
  status: string;
  timeWindowStart?: string;
  timeWindowEnd?: string;
  estimatedDuration?: number;
  routingRequirements?: JobRecord['routingRequirements'];
};

type JobFormData = {
  customerId: string;
  customerName: string;
  deliveryAddress: string;
  pickupAddress: string;
  priority: string;
  timeWindowStart: string;
  timeWindowEnd: string;
  estimatedDuration: string;
  palletCount: string;
  palletLengthIn: string;
  palletWidthIn: string;
  palletHeightIn: string;
  palletWeightLb: string;
  stackable: boolean;
  fragile: boolean;
  maxStackLevels: string;
  maxStackHeightIn: string;
  additionalPalletGroups: Array<{
    id: string;
    label: string;
    quantity: string;
    lengthIn: string;
    widthIn: string;
    heightIn: string;
    weightLb: string;
    stackable: boolean;
    fragile: boolean;
    maxStackLevels: string;
  }>;
  requiredEquipment: string;
  requiredVehicleFeatures: string;
  allowedVehicleIds: string[];
  prohibitedVehicleIds: string[];
  requiredDriverId: string;
  requiredDriverName: string;
  allowedDriverIds: string[];
  prohibitedDriverIds: string[];
  requiredCertifications: string;
  siteAccessNotes: string;
  accessCode: string;
  accessCodeRequired: boolean;
  gateInstructions: string;
  stopPosition: 'any' | 'first' | 'last';
  dockAppointment: boolean;
  liftgateRequired: boolean;
  insideDelivery: boolean;
  temperatureRequirement: string;
  hazmatClass: string;
  handlingRequirement: string;
};

const SAVED_VIEWS_STORAGE_KEY = 'trovan.jobs.savedViews';
const SEARCHABLE_FILTER_KEYS = new Set<FilterKey>(['all', 'today', 'unassigned', 'high', 'completed']);
const SEARCHABLE_STATUS_KEYS = new Set<StatusFilter>(['all', 'pending', 'assigned', 'in_progress', 'completed']);
const SEARCHABLE_PRIORITY_KEYS = new Set<PriorityFilter>(['all', 'low', 'normal', 'high', 'urgent']);
const SEARCHABLE_ASSIGNMENT_KEYS = new Set<AssignmentFilter>(['all', 'assigned', 'unassigned']);

const parseSavedViews = (): SavedViewRecord[] => {
  try {
    const raw = localStorage.getItem(SAVED_VIEWS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const persistSavedViews = (views: SavedViewRecord[]) => {
  localStorage.setItem(SAVED_VIEWS_STORAGE_KEY, JSON.stringify(views));
};

const normalizeFilter = (value: string | null): FilterKey =>
  value && SEARCHABLE_FILTER_KEYS.has(value as FilterKey) ? (value as FilterKey) : 'all';

const normalizeStatusFilter = (value: string | null): StatusFilter =>
  value && SEARCHABLE_STATUS_KEYS.has(value as StatusFilter) ? (value as StatusFilter) : 'all';

const normalizePriorityFilter = (value: string | null): PriorityFilter =>
  value && SEARCHABLE_PRIORITY_KEYS.has(value as PriorityFilter) ? (value as PriorityFilter) : 'all';

const normalizeAssignmentFilter = (value: string | null): AssignmentFilter =>
  value && SEARCHABLE_ASSIGNMENT_KEYS.has(value as AssignmentFilter) ? (value as AssignmentFilter) : 'all';

const slugifyViewName = (value: string) =>
  value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || `view-${Date.now()}`;

const parseCsvLine = (line: string) => {
  const values: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const next = line[index + 1];

    if (char === '"') {
      if (inQuotes && next === '"') {
        current += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (char === ',' && !inQuotes) {
      values.push(current.trim());
      current = '';
      continue;
    }

    current += char;
  }

  values.push(current.trim());
  return values;
};

const normalizeImportPriority = (value: string | undefined): ImportCandidate['priority'] => {
  const normalized = String(value || 'normal').toLowerCase();
  if (normalized === 'low' || normalized === 'high' || normalized === 'urgent') {
    return normalized;
  }
  return 'normal';
};

const toDateTimeLocal = (date: Date) => {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
};

const createDefaultFormData = (): JobFormData => {
  const start = new Date(Date.now() + 60 * 60 * 1000);
  const end = new Date(Date.now() + 3 * 60 * 60 * 1000);
  return {
    customerId: '',
    customerName: '',
    deliveryAddress: '',
    pickupAddress: '',
    priority: 'normal',
    timeWindowStart: toDateTimeLocal(start),
    timeWindowEnd: toDateTimeLocal(end),
    estimatedDuration: '45',
    palletCount: '',
    palletLengthIn: '48',
    palletWidthIn: '40',
    palletHeightIn: '',
    palletWeightLb: '',
    stackable: true,
    fragile: false,
    maxStackLevels: '',
    maxStackHeightIn: '',
    additionalPalletGroups: [],
    requiredEquipment: '',
    requiredVehicleFeatures: '',
    allowedVehicleIds: [],
    prohibitedVehicleIds: [],
    requiredDriverId: '',
    requiredDriverName: '',
    allowedDriverIds: [],
    prohibitedDriverIds: [],
    requiredCertifications: '',
    siteAccessNotes: '',
    accessCode: '',
    accessCodeRequired: false,
    gateInstructions: '',
    stopPosition: 'any',
    dockAppointment: false,
    liftgateRequired: false,
    insideDelivery: false,
    temperatureRequirement: '',
    hazmatClass: '',
    handlingRequirement: '',
  };
};

const optionalNumber = (value: unknown): number | undefined => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && String(value ?? '').trim() !== ''
    ? parsed
    : undefined;
};

const optionalBoolean = (value: unknown): boolean | undefined => {
  if (typeof value === 'boolean') return value;
  const normalized = String(value ?? '').trim().toLowerCase();
  if (['true', 'yes', '1', 'y'].includes(normalized)) return true;
  if (['false', 'no', '0', 'n'].includes(normalized)) return false;
  return undefined;
};

const toIsoFromLocal = (value: string): string | undefined => {
  if (!value.trim()) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

const parseEquipmentList = (value: string): string[] =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

const buildRoutingRequirements = (
  formData: JobFormData,
): JobRecord['routingRequirements'] => {
  const primaryPalletGroup: PalletLoadUnit | null = [
    formData.palletCount,
    formData.palletLengthIn,
    formData.palletWidthIn,
    formData.palletHeightIn,
    formData.palletWeightLb,
  ].every((value) => optionalNumber(value))
    ? {
        id: 'primary-pallet-group',
        label: 'Primary pallets',
        quantity: Number(formData.palletCount),
        lengthIn: Number(formData.palletLengthIn),
        widthIn: Number(formData.palletWidthIn),
        heightIn: Number(formData.palletHeightIn),
        weightLb: Number(formData.palletWeightLb),
        stackable: formData.stackable,
        fragile: formData.fragile,
        maxStackLevels: optionalNumber(formData.maxStackLevels),
      }
    : null;
  const additionalPalletGroups = formData.additionalPalletGroups.flatMap(
    (group): PalletLoadUnit[] => {
      const values = [
        group.quantity,
        group.lengthIn,
        group.widthIn,
        group.heightIn,
        group.weightLb,
      ].map(optionalNumber);
      if (values.some((value) => value === undefined)) return [];
      return [{
        id: group.id,
        label: group.label.trim() || 'Pallet group',
        quantity: values[0] as number,
        lengthIn: values[1] as number,
        widthIn: values[2] as number,
        heightIn: values[3] as number,
        weightLb: values[4] as number,
        stackable: group.stackable,
        fragile: group.fragile,
        maxStackLevels: optionalNumber(group.maxStackLevels),
      }];
    },
  );
  return {
    load: {
    palletCount: optionalNumber(formData.palletCount),
    palletLengthIn: optionalNumber(formData.palletLengthIn),
    palletWidthIn: optionalNumber(formData.palletWidthIn),
    palletHeightIn: optionalNumber(formData.palletHeightIn),
    palletWeightLb: optionalNumber(formData.palletWeightLb),
    stackable: formData.stackable,
    fragile: formData.fragile,
    maxStackLevels: optionalNumber(formData.maxStackLevels),
    maxStackHeightIn: optionalNumber(formData.maxStackHeightIn),
    palletGroups: [
      ...(primaryPalletGroup ? [primaryPalletGroup] : []),
      ...additionalPalletGroups,
    ],
  },
  requiredEquipment: parseEquipmentList(formData.requiredEquipment),
  requiredDriverId: formData.requiredDriverId || undefined,
  requiredDriverName: formData.requiredDriverName.trim() || undefined,
  vehicle: {
    requiredFeatures: parseEquipmentList(formData.requiredVehicleFeatures),
    allowedVehicleIds: formData.allowedVehicleIds,
    prohibitedVehicleIds: formData.prohibitedVehicleIds,
  },
  driver: {
    allowedDriverIds: formData.allowedDriverIds,
    prohibitedDriverIds: formData.prohibitedDriverIds,
    requiredCertifications: parseEquipmentList(formData.requiredCertifications),
  },
  sequence: {
    position: formData.stopPosition,
    strict: formData.stopPosition !== 'any',
  },
  site: {
    accessNotes: formData.siteAccessNotes.trim() || undefined,
    accessCode: formData.accessCode.trim() || undefined,
    accessCodeRequired: formData.accessCodeRequired,
    gateInstructions: formData.gateInstructions.trim() || undefined,
    dockAppointment: formData.dockAppointment,
    liftgateRequired: formData.liftgateRequired,
    insideDelivery: formData.insideDelivery,
  },
  temperatureRequirement: formData.temperatureRequirement.trim() || undefined,
  hazmatClass: formData.hazmatClass.trim() || undefined,
  handlingRequirement: formData.handlingRequirement.trim() || undefined,
  };
};

const extractRoutingRequirements = (
  record: Record<string, unknown>,
): JobRecord['routingRequirements'] => {
  const existing = record.routingRequirements;
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    return existing as JobRecord['routingRequirements'];
  }

  const list = (...keys: unknown[]) =>
    String(keys.find((value) => value !== undefined && value !== null) || '')
      .split(/[;,]/)
      .map((item) => item.trim())
      .filter(Boolean);
  const rawSequence = String(
    record.stopPosition || record.stop_position || record.sequencePosition || 'any',
  ).trim().toLowerCase();
  const sequencePosition = ['first', 'last'].includes(rawSequence)
    ? rawSequence as 'first' | 'last'
    : 'any';

  return {
    load: {
      palletCount: optionalNumber(record.palletCount ?? record.pallet_count),
      palletLengthIn: optionalNumber(record.palletLengthIn ?? record.pallet_length_in),
      palletWidthIn: optionalNumber(record.palletWidthIn ?? record.pallet_width_in),
      palletHeightIn: optionalNumber(record.palletHeightIn ?? record.pallet_height_in),
      palletWeightLb: optionalNumber(record.palletWeightLb ?? record.pallet_weight_lb),
      fragile: optionalBoolean(record.fragile),
      maxStackLevels: optionalNumber(record.maxStackLevels ?? record.max_stack_levels),
      maxStackHeightIn: optionalNumber(record.maxStackHeightIn ?? record.max_stack_height_in),
      stackable: optionalBoolean(record.stackable ?? record.nonStackable) === undefined
        ? undefined
        : optionalBoolean(record.stackable) ?? !optionalBoolean(record.nonStackable),
    },
    requiredEquipment: list(record.requiredEquipment, record.required_equipment),
    requiredDriverId: String(record.requiredDriverId || record.required_driver_id || '').trim() || undefined,
    requiredDriverName: String(record.requiredDriverName || record.required_driver || '').trim() || undefined,
    vehicle: {
      requiredFeatures: list(record.requiredVehicleFeatures, record.required_vehicle_features),
      allowedVehicleIds: list(record.allowedVehicleIds, record.allowed_vehicle_ids),
      prohibitedVehicleIds: list(record.prohibitedVehicleIds, record.prohibited_vehicle_ids),
    },
    driver: {
      allowedDriverIds: list(record.allowedDriverIds, record.allowed_driver_ids),
      prohibitedDriverIds: list(record.prohibitedDriverIds, record.prohibited_driver_ids),
      requiredCertifications: list(record.requiredCertifications, record.required_certifications),
    },
    sequence: {
      position: sequencePosition,
      strict: sequencePosition !== 'any',
    },
    site: {
      accessNotes: String(record.siteAccessNotes || record.site_access || record.accessNotes || '').trim() || undefined,
      accessCode: String(record.accessCode || record.access_code || '').trim() || undefined,
      accessCodeRequired: optionalBoolean(record.accessCodeRequired ?? record.access_code_required),
      gateInstructions: String(record.gateInstructions || record.gate_instructions || '').trim() || undefined,
      dockAppointment: optionalBoolean(record.dockAppointment ?? record.dock_appointment),
      liftgateRequired: optionalBoolean(record.liftgateRequired ?? record.liftgate_required),
      insideDelivery: optionalBoolean(record.insideDelivery ?? record.inside_delivery),
    },
    temperatureRequirement: String(record.temperatureRequirement || record.temperature || '').trim() || undefined,
    hazmatClass: String(record.hazmatClass || record.hazmat || '').trim() || undefined,
    handlingRequirement: String(record.handlingRequirement || record.handling || '').trim() || undefined,
  };
};

const normalizeImportCandidate = (record: Record<string, unknown>, index: number): ImportCandidate => ({
  customerId: String(record.customerId || record.customer_id || '').trim() || undefined,
  customerName: String(record.customerName || record.customer_name || record.customer || '').trim() || 'Imported customer',
  deliveryAddress: String(record.deliveryAddress || record.delivery_address || record.address || '').trim(),
  pickupAddress: String(record.pickupAddress || record.pickup_address || '').trim() || undefined,
  deliveryLocation: readImportCoordinate(record, 'delivery', index + 1),
  pickupLocation: readImportCoordinate(record, 'pickup', index + 1),
  priority: normalizeImportPriority(String(record.priority || record.jobPriority || 'normal')),
  status: String(record.status || 'pending').trim() || 'pending',
  timeWindowStart: String(record.timeWindowStart || record.time_window_start || '').trim() || undefined,
  timeWindowEnd: String(record.timeWindowEnd || record.time_window_end || '').trim() || undefined,
  estimatedDuration: optionalNumber(record.estimatedDuration ?? record.serviceDuration ?? record.service_duration),
  routingRequirements: extractRoutingRequirements(record),
});

const jobStatusTone = (status: string | undefined): StatusPillTone => {
  const normalized = String(status || 'pending').toLowerCase();
  if (normalized === 'completed') return 'success';
  if (normalized === 'in_progress') return 'info';
  if (normalized === 'assigned') return 'accent';
  if (normalized === 'cancelled' || normalized === 'failed') return 'danger';
  if (normalized === 'urgent') return 'warning';
  return 'default';
};

const priorityTone = (priority: string | undefined): StatusPillTone => {
  const normalized = String(priority || 'normal').toLowerCase();
  if (normalized === 'urgent') return 'danger';
  if (normalized === 'high') return 'warning';
  return 'default';
};

const readinessTone = (job: JobRecord): StatusPillTone => {
  const status = job.routingReadiness?.status;
  if (status === 'routable') return 'success';
  if (status === 'access_risk' || status === 'appointment_risk') return 'warning';
  if (status === 'capacity_risk' || status === 'missing_data') return 'danger';
  return 'default';
};

const readinessLabel = (job: JobRecord) =>
  String(job.routingReadiness?.status || 'missing_data').replace(/_/g, ' ');

const formatLoadSummary = (job: JobRecord) => {
  const summary = job.routingReadiness?.loadSummary;
  if (!summary?.palletCount) return 'Load details pending';
  const parts = [`${summary.palletCount} pallets`];
  if (summary.totalWeightKg) parts.push(`${Math.round(summary.totalWeightKg * 2.20462).toLocaleString()} lb`);
  if (summary.totalVolumeM3) parts.push(`${(summary.totalVolumeM3 * 35.3147).toFixed(1)} cu ft`);
  parts.push(summary.stackable === false ? 'non-stackable' : 'stackable');
  return parts.join(' • ');
};

const formatReasonCodes = (job: JobRecord) =>
  job.routingReadiness?.reasonCodes.length
    ? job.routingReadiness.reasonCodes.map((code) => code.replace(/_/g, ' ').toLowerCase()).join(', ')
    : job.routingReadiness?.summary || 'Ready for routing';

const hasSpecialHandling = (job: JobRecord) =>
  Boolean(
    job.routingRequirements?.requiredEquipment?.length ||
      job.routingRequirements?.requiredDriverId ||
      job.routingRequirements?.requiredDriverName ||
      job.routingRequirements?.site?.dockAppointment ||
      job.routingRequirements?.site?.liftgateRequired ||
      job.routingRequirements?.site?.insideDelivery ||
      job.routingRequirements?.site?.accessNotes ||
      job.routingRequirements?.temperatureRequirement ||
      job.routingRequirements?.hazmatClass ||
      job.routingRequirements?.handlingRequirement,
  );

const readLocation = (value: unknown): { lat: number; lng: number } | null => {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as { lat?: unknown; lng?: unknown; latitude?: unknown; longitude?: unknown };
  const lat = Number(candidate.lat ?? candidate.latitude);
  const lng = Number(candidate.lng ?? candidate.longitude);
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
};

function JobMiniMap({ job }: { job: JobRecord }) {
  const layer = trovanMapLayers.clean;
  const pickup = readLocation(job.pickupLocation);
  const delivery = readLocation(job.deliveryLocation);
  const center = delivery || pickup || { lat: 39.7392, lng: -104.9903 };
  const line = [pickup, delivery].filter(Boolean) as Array<{ lat: number; lng: number }>;

  return (
    <Box
      data-testid="jobs-inspector-map"
      sx={{
        height: 170,
        overflow: 'hidden',
        borderRadius: 1,
        border: '1px solid',
        borderColor: 'divider',
        position: 'relative',
        '& .leaflet-container': { height: '100%', width: '100%', bgcolor: 'background.default' },
        '& .leaflet-tile-pane': { filter: layer.tileFilter },
      }}
    >
      <MapContainer
        attributionControl
        center={[center.lat, center.lng]}
        zoom={pickup && delivery ? 12 : 11}
        scrollWheelZoom={false}
        dragging={false}
        doubleClickZoom={false}
        zoomControl={false}
        style={{ height: '100%', width: '100%' }}
      >
        <FleetBasemap />
        {line.length === 2 ? (
          <Polyline
            positions={line.map((point) => [point.lat, point.lng] as [number, number])}
            pathOptions={{ color: '#08665e', weight: 3, dashArray: '5 7', opacity: 0.82 }}
          />
        ) : null}
        {pickup ? (
          <CircleMarker center={[pickup.lat, pickup.lng]} radius={6} pathOptions={{ color: '#0B1324', fillColor: '#fff', fillOpacity: 1, weight: 3 }} />
        ) : null}
        {delivery ? (
          <CircleMarker center={[delivery.lat, delivery.lng]} radius={7} pathOptions={{ color: '#B87333', fillColor: '#B87333', fillOpacity: 1, weight: 2 }} />
        ) : null}
      </MapContainer>
    </Box>
  );
}

const parseImportFile = async (file: File): Promise<ImportCandidate[]> => {
  const contents = await file.text();
  const fileName = file.name.toLowerCase();

  if (fileName.endsWith('.json')) {
    const parsed = JSON.parse(contents);
    const records = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.jobs) ? parsed.jobs : [];
    return records
      .map((record: unknown, index: number) =>
        normalizeImportCandidate((record as Record<string, unknown>) || {}, index),
      )
      .filter((record: ImportCandidate) => Boolean(record.deliveryAddress));
  }

  const lines = contents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    return [];
  }

  const headers = parseCsvLine(lines[0]);
  // Previously distributed CSVs had cargo headings without units or scope.
  // Never let a populated, unconsumed value silently become a planning default.
  const oldCargo = new Set(['weight', 'volume', 'palletlength', 'palletwidth', 'palletheight']);
  return lines
    .slice(1)
    .map((line, index) => {
      const values = parseCsvLine(line);
      const ambiguous: string[] = [];
      let hazmatFlag = false;
      headers.forEach((header, column) => {
        const value = values[column]?.trim();
        if (!value) return;
        const name = header.toLowerCase();
        if (oldCargo.has(name)) ambiguous.push(header);
        if (name === 'hazmat' || name === 'hazmatclass') {
          // An explicitly labeled class 1 is not a boolean. Under the old
          // "hazmat" heading the operator must disambiguate a standalone 1.
          if (/^(?:true|false|yes|no|y|n|0)$/i.test(value) || (name === 'hazmat' && value === '1')) {
            ambiguous.push(header);
            hazmatFlag = true;
          }
        }
      });
      if (ambiguous.length) {
        const cargoHint = ambiguous.some(key => oldCargo.has(key.toLowerCase()))
          ? ' Confirm the units and load scope. Use palletLengthIn, palletWidthIn, palletHeightIn and palletWeightLb only for verified per-pallet measurements; do not guess from total weight or volume.'
          : '';
        const hazmatHint = hazmatFlag ? ' Use hazmatClass with the verified class, or leave it blank only if no class applies.' : '';
        throw new Error(`Import blocked: Job ${index + 1} has ambiguous cargo columns: ${[...new Set(ambiguous)].join(', ')}.${cargoHint}${hazmatHint} Correct the CSV before importing; no jobs were created.`);
      }
      const record = headers.reduce<Record<string, string>>((accumulator, header, index) => {
        accumulator[header] = values[index] || '';
        return accumulator;
      }, {});
      return normalizeImportCandidate(record, index);
    })
    .filter((record) => Boolean(record.deliveryAddress));
};

const MAX_JOB_IMPORT_FILE_BYTES = 512 * 1024;

export default function JobsPageEnhancedV2() {
  const theme = useTheme();
  const compactBoard = useMediaQuery('(max-width:699px)', { noSsr: true });
  const navigate = useNavigate();
  const location = useLocation();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const jobsQuery = useJobsQuery();
  const customersQuery = useCustomersQuery();
  const createJobMutation = useCreateJobMutation();
  const updateJobMutation = useUpdateJobMutation();
  const loading = jobsQuery.isLoading || customersQuery.isLoading;
  const searchParams = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const activeFilter = normalizeFilter(searchParams.get('filter'));
  const searchTerm = searchParams.get('q') || '';
  const statusFilter = normalizeStatusFilter(searchParams.get('status'));
  const priorityFilter = normalizePriorityFilter(searchParams.get('priority'));
  const assignmentFilter = normalizeAssignmentFilter(searchParams.get('assignment'));
  const activeViewId = searchParams.get('view') || '';
  const dialogOpen = searchParams.get('create') === 'true';
  const importDialogOpen = searchParams.get('import') === 'true';
  const savedViewsOpen = searchParams.get('views') === 'true';
  const todayKey = new Date().toISOString().slice(0, 10);
  const driversQuery = useDriversQuery();
  const vehiclesQuery = useVehiclesQuery();
  const plannerQuery = usePlannerQuery(todayKey);

  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  const [selectedJobIds, setSelectedJobIds] = useState<string[]>([]);
  const [serviceTypeFilter, setServiceTypeFilter] = useState<ServiceTypeFilter>('all');
  const [timeWindowFilter, setTimeWindowFilter] = useState<TimeWindowFilter>('all');
  const [savedViews, setSavedViews] = useState<SavedViewRecord[]>(() => parseSavedViews());
  const [savedViewName, setSavedViewName] = useState('');
  const [importCandidates, setImportCandidates] = useState<ImportCandidate[]>([]);
  const [importFileName, setImportFileName] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const importInFlight = useRef(false);
  const importFileReading = useRef(false);
  const [importReview, setImportReview] = useState<string | null>(null);
  const [importReviewNotice, setImportReviewNotice] = useState(false);
  const importReviewButton = useRef<HTMLButtonElement>(null);
  const [bannerMessage, setBannerMessage] = useState<string | null>(null);
  const [moreFiltersOpen, setMoreFiltersOpen] = useState(false);
  const [inspectedJobId, setInspectedJobId] = useState<string | null>(null);
  function openJobDetails(id: string, trigger: HTMLElement) {
    // WebKit doesn't focus clicked buttons. Give Dialog the right return target
    // before it takes focus, without scrolling the operator's queue.
    trigger.focus({ preventScroll: true });
    setInspectedJobId(id);
  }
  const [activeMobileLane, setActiveMobileLane] = useState<OperationalJobLane>('needs');
  const mobileLaneRefs = useRef<Record<OperationalJobLane, HTMLButtonElement | null>>({
    needs: null,
    ready: null,
    assigned: null,
  });
  const [formData, setFormData] = useState<JobFormData>(() => createDefaultFormData());
  const [createError, setCreateError] = useState<string | null>(null);
  const createInFlight = useRef(false);

  useEffect(() => {
    if (importDialogOpen && importReview) importReviewButton.current?.focus();
  }, [importDialogOpen, importReview]);

  const updateUrl = (updates: Record<string, string | null | undefined>, options: { replace?: boolean } = {}) => {
    const nextParams = new URLSearchParams(location.search);
    Object.entries(updates).forEach(([key, value]) => {
      if (value === null || value === undefined || value === '') {
        nextParams.delete(key);
      } else {
        nextParams.set(key, value);
      }
    });
    navigate({ pathname: location.pathname, search: nextParams.toString() }, { replace: options.replace });
  };

  const updateQueueParams = (updates: Partial<SavedViewRecord['params']>) => {
    updateUrl({
      filter: updates.filter ?? activeFilter,
      q: updates.q ?? searchTerm,
      status: updates.status ?? statusFilter,
      priority: updates.priority ?? priorityFilter,
      assignment: updates.assignment ?? assignmentFilter,
      view: null,
    });
  };

  const selectMobileLane = (lane: OperationalJobLane) => {
    setActiveMobileLane(lane);
  };

  const handleMobileLaneKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, lane: OperationalJobLane) => {
    const index = BOARD_LANES.findIndex((item) => item.id === lane);
    let nextIndex = index;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (index + 1) % BOARD_LANES.length;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (index - 1 + BOARD_LANES.length) % BOARD_LANES.length;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = BOARD_LANES.length - 1;
    if (nextIndex === index) return;
    event.preventDefault();
    const nextLane = BOARD_LANES[nextIndex].id;
    selectMobileLane(nextLane);
    requestAnimationFrame(() => mobileLaneRefs.current[nextLane]?.focus());
  };

  useEffect(() => {
    if (jobsQuery.data) {
      setJobs(jobsQuery.data);
    }
  }, [jobsQuery.data]);

  useEffect(() => {
    if (customersQuery.data) {
      setCustomers(customersQuery.data);
    }
  }, [customersQuery.data]);

  useEffect(() => {
    persistSavedViews(savedViews);
  }, [savedViews]);

  useEffect(() => {
    if (!activeViewId) return;
    if (!savedViews.some((view) => view.id === activeViewId)) {
      updateUrl({ view: null }, { replace: true });
    }
  }, [activeViewId, savedViews]);

  const visibleJobs = useMemo(() => {
    const normalizedSearch = searchTerm.trim().toLowerCase();
    return jobs
      .filter((job) => job.status !== 'archived')
      .filter((job) => {
        switch (activeFilter) {
          case 'today':
            return String(job.createdAt || '').slice(0, 10) === todayKey;
          case 'unassigned':
            return !job.assignedRouteId && (job.status || 'pending') === 'pending';
          case 'high':
            return ['high', 'urgent'].includes(String(job.priority || '').toLowerCase());
          case 'completed':
            return String(job.status || '').toLowerCase() === 'completed';
          default:
            return true;
        }
      })
      .filter((job) => statusFilter === 'all' || String(job.status || 'pending').toLowerCase() === statusFilter)
      .filter((job) => priorityFilter === 'all' || String(job.priority || 'normal').toLowerCase() === priorityFilter)
      .filter((job) => {
        if (assignmentFilter === 'assigned') return Boolean(job.assignedRouteId);
        if (assignmentFilter === 'unassigned') return !job.assignedRouteId;
        return true;
      })
      .filter((job) => {
        if (serviceTypeFilter === 'special') return hasSpecialHandling(job);
        return true;
      })
      .filter((job) => {
        const hasWindow = Boolean(job.timeWindow?.start || job.timeWindowStart || job.timeWindow?.end || job.timeWindowEnd);
        if (timeWindowFilter === 'set') return hasWindow;
        if (timeWindowFilter === 'missing') return !hasWindow;
        return true;
      })
      .filter((job) => {
        if (!normalizedSearch) return true;
        const haystack = [
          job.id,
          job.customerName,
          job.deliveryAddress,
          job.pickupAddress,
          job.priority,
          job.status,
          job.assignedRouteId,
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(normalizedSearch);
      });
  }, [activeFilter, assignmentFilter, jobs, priorityFilter, searchTerm, serviceTypeFilter, statusFilter, timeWindowFilter, todayKey]);

  useEffect(() => {
    setSelectedJobIds((current) => current.filter((id) => visibleJobs.some((job) => job.id === id)));
  }, [visibleJobs]);

  const selectedJobs = visibleJobs.filter((job) => job.id && selectedJobIds.includes(job.id));
  const selectableJobIds = visibleJobs.map((job) => job.id).filter(Boolean) as string[];
  const allVisibleJobsSelected = selectableJobIds.length > 0 && selectedJobIds.length === selectableJobIds.length;
  const activeView = savedViews.find((view) => view.id === activeViewId) || null;
  const focusedJob = inspectedJobId ? jobs.find((job) => job.id === inspectedJobId) ?? null :
    selectedJobs[0] || visibleJobs[0] || null;
  const filterCount = [statusFilter, priorityFilter, assignmentFilter, activeFilter, serviceTypeFilter, timeWindowFilter].filter((value) => value !== 'all').length;
  const routeGroups = plannerQuery.data?.groups ?? [];
  const routeStops = plannerQuery.data?.stops ?? [];
  const drivers = driversQuery.data ?? [];
  const vehicles = vehiclesQuery.data ?? [];
  const focusedRoute = focusedJob ? getJobRoute(focusedJob, routeGroups, routeStops) : null;
  const focusedDriver = getJobDriver(focusedRoute, drivers);
  const focusedVehicle = focusedJob ? getJobVehicle(focusedJob, focusedRoute, vehicles) : null;
  const focusedCustomer = focusedJob
    ? customers.find((customer) => customer.id === focusedJob.customerId || customer.name === focusedJob.customerName) || null
    : null;
  const focusedVehicleFit = useMemo(() => {
    if (!focusedJob) return [];
    return vehicles
      .map((vehicle) => {
        const assignedDriver = drivers.find(
          (driver) =>
            driver.currentVehicleId === vehicle.id ||
            driver.assignedVehicleId === vehicle.id,
        );
        return {
          vehicle,
          driver: assignedDriver || null,
          fit: evaluateVehicleLoadFit({
            vehicle,
            driver: assignedDriver || null,
            jobs: [focusedJob],
          }),
        };
      })
      .sort((left, right) => {
        if (left.fit.fits !== right.fit.fits) return left.fit.fits ? -1 : 1;
        return (
          (left.fit.utilization.palletPositionPercent || 999) -
          (right.fit.utilization.palletPositionPercent || 999)
        );
      });
  }, [drivers, focusedJob, vehicles]);
  const queueCounts = {
    all: jobs.filter((job) => job.status !== 'archived').length,
    unassigned: jobs.filter((job) => !job.assignedRouteId && job.status !== 'archived').length,
    assigned: jobs.filter((job) => Boolean(job.assignedRouteId) && job.status !== 'archived').length,
    inTransit: jobs.filter((job) => String(job.status).toLowerCase() === 'in_progress').length,
    completed: jobs.filter((job) => String(job.status).toLowerCase() === 'completed').length,
  };

  const refreshJobs = async () => {
    const jobsData = await jobsQuery.refetch();
    if (jobsData.isSuccess) setJobs(jobsData.data);
    return jobsData;
  };

  const handleOptimizeSelected = () => {
    const params = new URLSearchParams();
    selectedJobIds.forEach((id) => params.append('jobId', id));
    navigate('/routing?' + params.toString());
  };

  const handleArchive = async () => {
    await Promise.all(selectedJobIds.map((id) => updateJobMutation.mutateAsync({ id, updates: { status: 'archived' } })));
    setSelectedJobIds([]);
    await refreshJobs();
    setBannerMessage('Selected jobs archived from the operator queue.');
  };

  const handleCancelSelected = async () => {
    await Promise.all(selectedJobIds.map((id) => updateJobMutation.mutateAsync({ id, updates: { status: 'cancelled' } })));
    setSelectedJobIds([]);
    await refreshJobs();
    setBannerMessage('Selected jobs marked cancelled.');
  };

  const handleExport = () => {
    const blob = new Blob([JSON.stringify(selectedJobs, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'trovan-jobs-export.json';
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleSubmit = async () => {
    if (createInFlight.current) return;
    createInFlight.current = true;
    setCreateError(null);
    try {
      const customer = customers.find((item) => item.id === formData.customerId);
      await createJobMutation.mutateAsync({
        customerId: customer?.id,
        customerName: formData.customerName || customer?.name || 'Unknown Customer',
        customerPhone: customer?.phone,
        customerEmail: customer?.email,
        deliveryAddress: formData.deliveryAddress,
        pickupAddress: formData.pickupAddress,
        timeWindowStart: toIsoFromLocal(formData.timeWindowStart),
        timeWindowEnd: toIsoFromLocal(formData.timeWindowEnd),
        estimatedDuration: optionalNumber(formData.estimatedDuration),
        routingRequirements: buildRoutingRequirements(formData),
        priority: formData.priority,
        status: 'pending',
      });
      setFormData(createDefaultFormData());
      updateUrl({ create: null });
      await refreshJobs();
      setBannerMessage('Job added with routing constraints and readiness context.');
    } catch (error) {
      setCreateError(getErrorMessage(error, 'Could not create this job. Your entered details have been kept.'));
    } finally {
      createInFlight.current = false;
    }
  };

  const handleImportSelection = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (importInFlight.current || importFileReading.current || importReview) {
      event.target.value = '';
      return;
    }

    importFileReading.current = true;
    setImportCandidates([]);
    setImportError(null);
    try {
      if (file.size > MAX_JOB_IMPORT_FILE_BYTES) {
        throw new Error('Import files must be 512 KB or smaller. Split large imports into reviewed batches.');
      }
      const parsed = await parseImportFile(file);
      if (parsed.length > MAX_JOBS_PER_IMPORT) {
        throw new Error(`Import at most ${MAX_JOBS_PER_IMPORT} jobs at a time. Split this file into smaller batches.`);
      }
      setImportCandidates(parsed);
      setImportFileName(file.name);
      setImportError(parsed.length ? null : 'No valid jobs were found in the selected file.');
      updateUrl({ import: 'true' });
    } catch (error) {
      console.error('Failed to parse import file', error);
      setImportCandidates([]);
      setImportFileName(file.name);
      setImportError(error instanceof Error && error.message.startsWith('Import ')
        ? error.message
        : 'Import supports JSON arrays or CSV files with customerName and deliveryAddress columns.');
      updateUrl({ import: 'true' });
    } finally {
      importFileReading.current = false;
      event.target.value = '';
    }
  };

  const closeImportDialog = () => {
    if (importInFlight.current || importReview) return;
    updateUrl({ import: null });
  };

  const handleReviewImport = () => {
    setImportReview(null);
    setImportReviewNotice(true);
    setServiceTypeFilter('all');
    setTimeWindowFilter('all');
    updateUrl({
      import: null, layout: 'list', view: null, q: null, filter: null,
      status: null, priority: null, assignment: null,
    }, { replace: true });
    void refreshJobs();
  };

  const handleImportJobs = async () => {
    if (importInFlight.current || importFileReading.current || importReview) return;
    if (!importCandidates.length) {
      setImportError('Choose a file with at least one valid job row before importing.');
      return;
    }

    importInFlight.current = true;
    setImporting(true);
    setImportError(null);
    setBannerMessage(null);

    const acknowledgedIds = new Set<string>();
    let writePending = false;
    let verifying = false;
    try {
      if (importCandidates.length > MAX_JOBS_PER_IMPORT) {
        throw new Error(`Import at most ${MAX_JOBS_PER_IMPORT} jobs at a time.`);
      }
      for (const candidate of importCandidates) {
        const matchedCustomer = customers.find((customer) => {
            if (candidate.customerId && customer.id === candidate.customerId) return true;
            return customer.name.toLowerCase() === candidate.customerName.toLowerCase();
        });
        const requiredDriverId = candidate.routingRequirements?.requiredDriverId?.trim();
        const requiredDriverName = candidate.routingRequirements?.requiredDriverName?.trim();
        const matchedDriver = drivers.find((driver) => {
            if (requiredDriverId && driver.id === requiredDriverId) return true;
            if (!requiredDriverName) return false;
            const requested = requiredDriverName.toLowerCase();
            return formatPersonName(driver).toLowerCase() === requested ||
              String(driver.email || '').toLowerCase() === requested;
        });
        if ((requiredDriverId || requiredDriverName) && !matchedDriver) {
          throw new Error(
            `Required driver "${requiredDriverName || requiredDriverId}" was not found in this workspace.`,
          );
        }
        const routingRequirements = candidate.routingRequirements
          ? {
              ...candidate.routingRequirements,
              requiredDriverId: matchedDriver?.id || requiredDriverId,
              requiredDriverName: matchedDriver
                ? formatPersonName(matchedDriver)
                : requiredDriverName,
            }
          : candidate.routingRequirements;

        writePending = true;
        const response: unknown = await createJobMutation.mutateAsync({
          customerId: matchedCustomer?.id,
          customerName: matchedCustomer?.name || candidate.customerName,
          customerPhone: matchedCustomer?.phone,
          customerEmail: matchedCustomer?.email,
          deliveryAddress: candidate.deliveryAddress,
          pickupAddress: candidate.pickupAddress,
          deliveryLocation: candidate.deliveryLocation,
          pickupLocation: candidate.pickupLocation,
          timeWindowStart: candidate.timeWindowStart,
          timeWindowEnd: candidate.timeWindowEnd,
          estimatedDuration: candidate.estimatedDuration,
          routingRequirements,
          priority: candidate.priority,
          status: candidate.status || 'pending',
        });
        const data = unwrapApiData<unknown>(response);
        const id = isRecord(data) && isRecord(data.job) ? data.job.id : undefined;
        if ((isRecord(response) && response.error != null) ||
          typeof id !== 'string' || !id.trim() || acknowledgedIds.has(id)) {
          throw new Error('The server did not return a distinct job receipt.');
        }
        acknowledgedIds.add(id);
        writePending = false;
      }

      verifying = true;
      const readback = await refreshJobs();
      const readbackIds = new Set(readback.data?.map(job => job.id));
      if (!readback.isSuccess || [...acknowledgedIds].some(id => !readbackIds.has(id))) {
        throw new Error('The Jobs queue did not confirm the new receipts.');
      }
      setImportCandidates([]);
      setImportFileName('');
      setImportReviewNotice(false);
      updateUrl({ import: null });
      setBannerMessage(`Imported ${acknowledgedIds.size} ${acknowledgedIds.size === 1 ? 'job' : 'jobs'} into the operator queue.`);
    } catch (error) {
      const acknowledged = acknowledgedIds.size;
      const explicitlyRejected = error instanceof ApiError && [400, 401, 403, 422, 429].includes(error.status);
      const unknownWrite = writePending && !explicitlyRejected;
      if (verifying || unknownWrite || acknowledged > 0) {
        setImportCandidates([]);
        setImportFileName('');
        const summary = verifying
          ? `The server acknowledged ${acknowledged} of ${importCandidates.length} rows, but a fresh Jobs read could not confirm the full batch.`
          : unknownWrite
          ? `The server may have saved row ${acknowledged + 1}, but its result is unknown. ${acknowledged > 0
            ? `Earlier rows acknowledged: ${acknowledged}. `
            : ''}No later rows were sent.`
          : `The server acknowledged ${acknowledged} of ${importCandidates.length} rows before the import stopped.`;
        setImportReview(summary);
      } else {
        setImportError(getErrorMessage(error, 'One or more jobs could not be imported. Check the file and try again.'));
      }
    } finally {
      importInFlight.current = false;
      setImporting(false);
    }
  };

  const handleSaveCurrentView = () => {
    const name = savedViewName.trim() || `Queue view ${savedViews.length + 1}`;
    const id = slugifyViewName(name);
    const nextView: SavedViewRecord = {
      id,
      name,
      createdAt: new Date().toISOString(),
      params: {
        filter: activeFilter,
        q: searchTerm,
        status: statusFilter,
        priority: priorityFilter,
        assignment: assignmentFilter,
      },
    };

    const deduped = savedViews.filter((view) => view.id !== id && view.name.toLowerCase() !== name.toLowerCase());
    const nextViews = [nextView, ...deduped].slice(0, 12);
    setSavedViews(nextViews);
    setSavedViewName('');
    updateUrl({
      filter: nextView.params.filter,
      q: nextView.params.q,
      status: nextView.params.status,
      priority: nextView.params.priority,
      assignment: nextView.params.assignment,
      view: nextView.id,
    });
    setBannerMessage(`Saved view \"${name}\" is ready to reuse.`);
  };

  const handleApplyView = (view: SavedViewRecord) => {
    updateUrl({
      filter: view.params.filter,
      q: view.params.q,
      status: view.params.status,
      priority: view.params.priority,
      assignment: view.params.assignment,
      view: view.id,
      views: null,
    });
  };

  const handleDeleteView = (viewId: string) => {
    setSavedViews((current) => current.filter((view) => view.id !== viewId));
    if (activeViewId === viewId) {
      updateUrl({ view: null });
    }
  };

  if (loading) {
    return <LoadingState label="Loading jobs queue..." minHeight="50vh" />;
  }

  if (isAccessDeniedError(jobsQuery.error) || (jobsQuery.isError && !jobsQuery.data)) {
    return <Box sx={{ py: 2 }}>
      <Typography component="h1" variant="h4" sx={{ mb: 2 }}>Jobs unavailable</Typography>
      <Alert severity="error">We could not load your jobs. Try again to recover the queue.</Alert>
      <Button sx={{ mt: 2 }} variant="outlined" disabled={jobsQuery.isFetching}
        onClick={() => void jobsQuery.refetch()}>Retry jobs</Button>
    </Box>;
  }

  return (
    <Box
      data-testid="jobs-page"
      className="jobs-workspace"
      data-layout={searchParams.get('layout') === 'list' ? 'list' : 'board'}
      data-color-mode={theme.palette.mode}
      sx={{
        display: 'grid',
        gap: 1.25,
        minWidth: 0,
        pb: selectedJobIds.length ? 8 : 0,
      }}
    >
      <input ref={fileInputRef} type="file" accept=".json,.csv" hidden onChange={handleImportSelection} />
      {jobsQuery.isError ? <Alert severity="warning" action={
        <Button color="inherit" disabled={jobsQuery.isFetching} onClick={() => void jobsQuery.refetch()}>Retry jobs</Button>
      }>Jobs could not be refreshed. Showing the last successfully loaded queue.</Alert> : null}
      {importReviewNotice && !importDialogOpen ? (
        <Alert severity="warning" onClose={() => setImportReviewNotice(false)}>
          Compare the original file with Jobs. Upload only rows you confirm are missing.
        </Alert>
      ) : null}

      {bannerMessage ? (
        <Alert severity="success" onClose={() => setBannerMessage(null)}>
          {bannerMessage}
        </Alert>
      ) : null}

      <SurfacePanel data-testid="jobs-command-panel" variant="command" padding={0} sx={{ overflow: 'hidden' }}>
        {searchParams.get('layout') !== 'list' && <div className="jobs-board-heading"><h1>Jobs</h1><p>Manage incoming jobs from customers through to dispatch.</p></div>}
        <Stack
          direction={{ xs: 'column', xl: 'row' }}
          spacing={1}
          justifyContent="space-between"
          alignItems={{ xl: 'center' }}
          sx={{ px: 1.5, py: 1.5 }}
        >
          <Stack direction="row" spacing={1} flexWrap="wrap" sx={{ width: '100%' }} useFlexGap>
            <TextField
              size="small"
              value={searchTerm}
              onChange={(event) => updateQueueParams({ q: event.target.value })}
              placeholder="Search jobs, customers, addresses..."
              inputProps={{ 'aria-label': 'Search jobs' }}
              sx={{ flex: 1, minWidth: { xs: '100%', sm: 220, xl: 280 } }}
            />
            <Button variant="outlined" onClick={() => setMoreFiltersOpen(true)} aria-haspopup="dialog">
              Filters{filterCount ? ` (${filterCount})` : ''}
            </Button>
            <div className="jobs-layout-toggle" role="group" aria-label="Jobs layout">
              <Button aria-pressed={searchParams.get('layout') === 'list'} onClick={() => updateUrl({ layout: 'list' })}>List</Button>
              <Button aria-pressed={searchParams.get('layout') !== 'list'} onClick={() => updateUrl({ layout: null })}>Board</Button>
            </div>
            <Button size="small" variant="contained" startIcon={<Add />} onClick={() => updateUrl({ create: 'true' })}>New Job</Button>
          </Stack>
        </Stack>
          <Stack className="jobs-secondary-tools" direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ px: 1.5, pb: 1.5 }}>
            <Button size="small" variant="text" startIcon={<FileUploadOutlined />} onClick={() => updateUrl({ import: 'true' })}>Import CSV</Button>
            <Button variant="text" endIcon={<KeyboardArrowDown />} onClick={() => updateUrl({ views: 'true' })}>
              Saved Views
            </Button>
            <StatusPill label={`${queueCounts.all} active`} />
            {activeView ? <StatusPill label={activeView.name} tone="accent" /> : null}
          </Stack>
        {filterCount > 0 || searchTerm ? (
          <Stack direction="row" spacing={1} alignItems="center" sx={{ px: 1.5, pb: 1 }}>
            <Typography variant="body2" color="text.secondary">{visibleJobs.length} matching jobs{filterCount ? ` · ${filterCount} filters applied` : ''}</Typography>
            <Button size="small" onClick={() => {
              setServiceTypeFilter('all');
              setTimeWindowFilter('all');
              updateUrl({ filter: 'all', q: null, status: null, priority: null, assignment: null, view: null });
            }}>Clear filters</Button>
          </Stack>
        ) : null}

      </SurfacePanel>

      <Box
        data-testid="jobs-workspace-grid"
        sx={{
          display: 'grid',
          gridTemplateColumns: '1fr',
          gap: 1.25,
          minWidth: 0,
          alignItems: 'start',
        }}
      >
        {searchParams.get('layout') !== 'list' ? <>
          <div className="jobs-status-board" data-testid="jobs-status-board">
            {compactBoard ? (
              <div className="jobs-mobile-lane-selector" role="tablist" aria-label="Job status lanes">
                {BOARD_LANES.map((lane) => {
                  const count = visibleJobs.filter((job) => jobLane(job, Boolean(getJobRoute(job, routeGroups, routeStops))) === lane.id).length;
                  const selected = activeMobileLane === lane.id;
                  return <Button
                    key={lane.id}
                    ref={(element) => { mobileLaneRefs.current[lane.id] = element; }}
                    id={`jobs-lane-tab-${lane.id}`}
                    role="tab"
                    aria-selected={selected}
                    aria-controls={`jobs-lane-panel-${lane.id}`}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => selectMobileLane(lane.id)}
                    onKeyDown={(event) => handleMobileLaneKeyDown(event, lane.id)}
                  >
                    {lane.title}<span aria-hidden="true"> · {count}</span><span className="jobs-sr-only">, {count} jobs</span>
                  </Button>;
                })}
              </div>
            ) : null}
            {BOARD_LANES.map((lane) => {
              const laneJobs = visibleJobs.filter((job) => jobLane(job, Boolean(getJobRoute(job, routeGroups, routeStops))) === lane.id);
              return <section
                className={`jobs-lane jobs-lane-${lane.id}`}
                key={lane.id}
                id={`jobs-lane-panel-${lane.id}`}
                role={compactBoard ? 'tabpanel' : undefined}
                aria-labelledby={compactBoard ? `jobs-lane-tab-${lane.id}` : undefined}
                aria-label={compactBoard ? undefined : `${lane.title}: ${laneJobs.length} jobs`}
                hidden={compactBoard && activeMobileLane !== lane.id}
              >
                <header><h2><span className="jobs-lane-dot" />{lane.title}<span className="jobs-lane-count">{laneJobs.length}</span></h2><p>{lane.description}</p></header>
                <div className="jobs-lane-cards">
                  {laneJobs.map((job) => {
                    const route = getJobRoute(job, routeGroups, routeStops);
                    const driver = getJobDriver(route, drivers);
                    const driverName = driver ? formatPersonName(driver)
                      : route?.driverId ? 'Driver name unavailable'
                      : route ? 'On route · Driver not assigned' : 'Driver details unavailable';
                    return <article key={job.id} className="jobs-board-card" data-selected={selectedJobIds.includes(job.id)}>
                      <button className="jobs-card-open" aria-label={`View job ${job.id}`} onClick={(event) => openJobDetails(job.id, event.currentTarget)}>
                        <h3>{job.customerName || 'Customer not specified'}</h3>
                        <p className="jobs-card-address">{job.deliveryAddress || 'Delivery address pending'}</p>
                        {lane.id !== 'assigned' && <span className={`jobs-card-status ${lane.id}`}>{lane.id === 'ready' ? '✓ Ready for planning' : jobAttentionLabel(job)}</span>}
                        {lane.id !== 'needs' && <p className="jobs-card-window">{formatJobWindow(job)}</p>}
                        {lane.id === 'assigned' && <span className="jobs-card-driver"><span className="jobs-driver-avatar">{driver ? driverName.split(' ').map((part) => part[0]).slice(0, 2).join('') : '—'}</span>{driverName}</span>}
                      </button>
                      <Checkbox size="small" className="jobs-card-select" inputProps={{ 'aria-label': `Select job ${job.id}` }} checked={selectedJobIds.includes(job.id)} onChange={() => setSelectedJobIds((ids) => ids.includes(job.id) ? ids.filter((id) => id !== job.id) : [...ids, job.id])} />
                    </article>;
                  })}
                  {!laneJobs.length && <p className="jobs-lane-empty">No jobs in this lane{searchTerm || filterCount ? ' match your filters' : ''}.</p>}
                </div>
                {lane.id === 'needs' && <Button className="jobs-lane-add" startIcon={<Add />} onClick={() => updateUrl({ create: 'true' })}>Add job</Button>}
              </section>;
            })}
          </div>
          {visibleJobs.some((job) => jobLane(job) === 'closed') && <Button onClick={() => updateUrl({ layout: 'list' })}>{visibleJobs.filter((job) => jobLane(job) === 'closed').length} completed, cancelled or failed jobs · View in list</Button>}
        </> : <SurfacePanel data-testid="jobs-table-panel" variant="command" sx={{ p: 0, minWidth: 0, overflow: 'hidden' }}>
          <Stack
            direction={{ xs: 'column', sm: 'row' }}
            spacing={1}
            justifyContent="space-between"
            alignItems={{ sm: 'center' }}
            sx={{ px: 1.2, py: 0.85, borderBottom: '1px solid', borderColor: 'divider' }}
          >
            <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
              <Checkbox
                size="small"
                inputProps={{ 'aria-label': 'Select all visible jobs' }}
                checked={allVisibleJobsSelected}
                indeterminate={selectedJobIds.length > 0 && selectedJobIds.length < selectableJobIds.length}
                onChange={() => {
                  if (allVisibleJobsSelected) {
                    setSelectedJobIds([]);
                  } else {
                    setSelectedJobIds(selectableJobIds);
                  }
                }}
              />
              <Typography variant="body2" color="text.secondary">
                Showing {visibleJobs.length ? 1 : 0} - {visibleJobs.length} of {queueCounts.all} jobs
              </Typography>
            </Stack>
            <Stack direction="row" spacing={1} alignItems="center">
              <Typography variant="body2" color="text.secondary">
                Promised window order
              </Typography>
              <IconButton
                size="small"
                aria-label="Table actions"
                onClick={() => updateUrl({ views: 'true' })}
              >
                <MoreHoriz fontSize="small" />
              </IconButton>
            </Stack>
          </Stack>

          <TableContainer sx={{ overflowX: 'auto' }}>
          <Table stickyHeader size="small" sx={{ width: '100%', tableLayout: 'fixed' }}>
            <TableHead
              sx={(theme) => ({
                '& .MuiTableCell-head': {
                  bgcolor:
                    theme.palette.mode === 'dark'
                      ? trovanColors.dark.surfaceAlt
                      : trovanColors.light.surfaceAlt,
                  backgroundImage: 'none',
                  color: 'text.secondary',
                  borderBottom: '1px solid',
                  borderColor: 'divider',
                  boxShadow: `0 1px 0 ${alpha(theme.palette.common.black, theme.palette.mode === 'dark' ? 0.35 : 0.12)}`,
                  zIndex: theme.zIndex.appBar - 1,
                },
              })}
            >
              <TableRow>
                <TableCell padding="checkbox" sx={{ width: 38 }} />
                <TableCell sx={{ width: 82, whiteSpace: 'nowrap' }}>Job ID</TableCell>
                <TableCell sx={{ width: 132, whiteSpace: 'nowrap' }}>Customer</TableCell>
                <TableCell sx={{ width: { xs: 160, xl: 190 }, whiteSpace: 'nowrap' }}>Address</TableCell>
                <TableCell sx={{ width: 118, whiteSpace: 'nowrap' }}>Time Window</TableCell>
                <TableCell sx={{ width: 76, whiteSpace: 'nowrap' }}>Priority</TableCell>
                <TableCell sx={{ width: 84, whiteSpace: 'nowrap' }}>Status</TableCell>
                <TableCell sx={{ width: 108, whiteSpace: 'nowrap', display: { xs: 'none', xl: 'table-cell' } }}>Driver</TableCell>
                <TableCell sx={{ width: 112, whiteSpace: 'nowrap', display: { xs: 'none', xl: 'table-cell' } }}>Vehicle</TableCell>
                <TableCell sx={{ width: 76, whiteSpace: 'nowrap', display: { xs: 'none', md: 'table-cell' } }}>Route</TableCell>
                <TableCell sx={{ width: 76, whiteSpace: 'nowrap', display: { xs: 'none', md: 'table-cell' } }}>ETA</TableCell>
                <TableCell sx={{ width: 48, whiteSpace: 'nowrap' }}>Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {visibleJobs.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={12}>
                    <Stack spacing={0.75} sx={{ py: 2 }}>
                      <Typography variant="subtitle1">No jobs match this queue view</Typography>
                      <Typography variant="body2" color="text.secondary">
                        Adjust search, filter chips, or apply a different saved view.
                      </Typography>
                    </Stack>
                  </TableCell>
                </TableRow>
              ) : null}
              {visibleJobs.map((job) => {
                const route = getJobRoute(job, routeGroups, routeStops);
                const driver = getJobDriver(route, drivers);
                const vehicle = getJobVehicle(job, route, vehicles);
                const routeLabel = route?.label || route?.id || job.assignedRouteId || '—';
                const eta = formatJobEta(route, job, routeStops);

                return (
                <TableRow
                  key={job.id}
                  hover
                  selected={job.id ? selectedJobIds.includes(job.id) : false}
                  tabIndex={0}
                  aria-label={`View job ${job.id || 'job'}`}
                  onClick={(event) => job.id && openJobDetails(job.id, event.currentTarget)}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if ((event.key === 'Enter' || event.key === ' ') && job.id) {
                      event.preventDefault();
                      openJobDetails(job.id, event.currentTarget);
                    }
                  }}
                  sx={{
                    cursor: 'pointer',
                    '&.Mui-selected': {
                      bgcolor: alpha('#B97129', 0.08),
                    },
                    '& .MuiTableCell-root': {
                      py: 0.8,
                      verticalAlign: 'top',
                      fontSize: '0.84rem',
                    },
                  }}
                >
                  <TableCell padding="checkbox">
                    <Checkbox
                      size="small"
                      inputProps={{ 'aria-label': `Select job ${job.id}` }}
                      checked={job.id ? selectedJobIds.includes(job.id) : false}
                      onClick={(event) => event.stopPropagation()}
                      onChange={(event) => {
                        event.stopPropagation();
                        if (!job.id) return;
                        setSelectedJobIds((current) => (
                          current.includes(job.id as string)
                            ? current.filter((id) => id !== job.id)
                            : [...current, job.id as string]
                        ));
                      }}
                    />
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', fontWeight: 600 }}>
                    {job.id?.slice(0, 8) || '—'}
                  </TableCell>
                  <TableCell sx={{ overflow: 'hidden' }}>
                    <Typography
                      variant="body2"
                      sx={{ fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                    >
                      {job.customerName || 'Unassigned customer'}
                    </Typography>
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ whiteSpace: 'nowrap', display: 'block', overflow: 'hidden', textOverflow: 'ellipsis' }}
                      >
                        {job.id}
                      </Typography>
                  </TableCell>
                  <TableCell sx={{ overflow: 'hidden' }}>
                    <Typography variant="body2" sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {job.deliveryAddress || 'Address pending'}
                    </Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ whiteSpace: 'nowrap', display: 'block', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {job.pickupAddress || 'Pickup pending'}
                    </Typography>
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {formatJobWindow(job)}
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <StatusPill
                      label={job.priority || 'normal'}
                      tone={priorityTone(job.priority)}
                    />
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <StatusPill
                      label={String(job.status || 'pending').replace(/_/g, ' ')}
                      tone={jobStatusTone(job.status)}
                    />
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', display: { xs: 'none', xl: 'table-cell' } }}>
                    {driver ? formatPersonName(driver) : '—'}
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', display: { xs: 'none', xl: 'table-cell' } }}>
                    {vehicle ? formatVehicleName(vehicle) : '—'}
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', display: { xs: 'none', md: 'table-cell' } }}>
                    {routeLabel}
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', display: { xs: 'none', md: 'table-cell' } }}>
                    {eta}
                  </TableCell>
                  <TableCell>
                    <IconButton
                      size="small"
                      aria-label={`Actions for ${job.id || 'job'}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (!job.id) return;
                        openJobDetails(job.id, event.currentTarget);
                      }}
                    >
                      <MoreHoriz fontSize="small" />
                    </IconButton>
                  </TableCell>
                </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
      </SurfacePanel>}

        <Dialog className="jobs-dialog" open={inspectedJobId !== null} onClose={() => setInspectedJobId(null)} fullWidth maxWidth="md" scroll="paper">
          <DialogTitle>Job details</DialogTitle>
          <DialogContent>
        <SurfacePanel data-testid="jobs-inspector" variant="command" sx={{ p: 0, minWidth: 0, overflow: 'hidden' }}>
          {focusedJob ? (
            <Stack spacing={1.25}>
              <Stack direction="row" justifyContent="space-between" alignItems="flex-start" sx={{ px: 1.2, pt: 1.2 }}>
                <Box sx={{ minWidth: 0 }}>
                  <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                    <Typography variant="h5" sx={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {focusedJob.id || 'Job'}
                    </Typography>
                    <StatusPill label={String(focusedJob.status || 'pending').replace(/_/g, ' ')} tone={jobStatusTone(focusedJob.status)} />
                    <StatusPill label={readinessLabel(focusedJob)} tone={readinessTone(focusedJob)} />
                  </Stack>
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
                    {readinessLabel(focusedJob)}
                  </Typography>
                </Box>
                <StatusPill label="Selected job" tone="accent" />
              </Stack>

              <Box sx={{ px: 1.2 }}>
                <JobMiniMap job={focusedJob} />
              </Box>
              <Box sx={{ px: 1.2, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
                <Box><Typography variant="caption" color="text.secondary">Route</Typography><Typography variant="body2">{focusedRoute?.label || focusedRoute?.id || focusedJob.assignedRouteId || 'Unassigned'}</Typography></Box>
                <Box><Typography variant="caption" color="text.secondary">ETA</Typography><Typography variant="body2">{formatJobEta(focusedRoute, focusedJob, routeStops)}</Typography></Box>
              </Box>

              <Stack spacing={1.1} sx={{ px: 1.2, pb: 1.2 }}>
                <Box>
                  <Stack direction="row" justifyContent="space-between" alignItems="center">
                    <Typography variant="subtitle2">Customer</Typography>
                    <Button
                      size="small"
                      variant="text"
                      disabled={!focusedCustomer?.id}
                      onClick={() => focusedCustomer?.id && navigate(`/customers?customerId=${encodeURIComponent(focusedCustomer.id)}`)}
                    >
                      View customer
                    </Button>
                  </Stack>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {focusedCustomer?.name || focusedJob.customerName || 'Unassigned customer'}
                  </Typography>
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                    {focusedCustomer?.phone || focusedJob.customerPhone || 'Phone pending'}
                  </Typography>
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
                    {focusedCustomer?.email || focusedJob.customerEmail || 'Email pending'}
                  </Typography>
                </Box>

                <Divider />

                <Box>
                  <Typography variant="subtitle2">Address</Typography>
                  <Typography variant="body2" sx={{ mt: 0.25, fontWeight: 500 }}>
                    {focusedJob.deliveryAddress || 'Delivery address pending'}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    Pickup: {focusedJob.pickupAddress || 'Not set'}
                  </Typography>
                </Box>

                <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1 }}>
                  <SurfacePanel variant="muted" padding={1}>
                    <Typography variant="subtitle2">Service Details</Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
                      Service type
                    </Typography>
                    <Typography variant="body2">Delivery</Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>
                      Capacity needed
                    </Typography>
                    <Typography variant="body2">{formatLoadSummary(focusedJob)}</Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>
                      Promised window
                    </Typography>
                    <Typography variant="body2">{formatJobWindow(focusedJob)}</Typography>
                  </SurfacePanel>

                  <SurfacePanel variant="muted" padding={1}>
                    <Typography variant="subtitle2">Notes</Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
                      Service notes
                    </Typography>
                    <Typography variant="body2">
                      {focusedJob.routingRequirements?.site?.accessNotes || focusedCustomer?.notes || 'No site notes recorded'}
                    </Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>
                      Special instructions
                    </Typography>
                    <Typography variant="body2">
                      {formatReasonCodes(focusedJob)}
                    </Typography>
                  </SurfacePanel>
                </Box>

                {inspectedJobId && <JobCargoPanel key={focusedJob.id} job={focusedJob} readJob={async (id) => {
                  const fresh = await refreshJobs();
                  return fresh.isSuccess ? fresh.data.find(item => item.id === id) : undefined;
                }} />}

                <SurfacePanel variant="muted" padding={1}>
                  <Typography variant="subtitle2">Fleet fit estimate</Typography>
                  <Typography variant="caption" color="text.secondary">
                    Rough planning estimate from configured weight, volume, pallet floor positions, stack limits, features, and driver rules. Confirm axle balance and securement before loading.
                  </Typography>
                  <Stack spacing={0.8} sx={{ mt: 1 }} data-testid="job-fleet-fit-estimate">
                    {focusedVehicleFit.length ? focusedVehicleFit.slice(0, 6).map(({ vehicle, driver, fit }) => (
                      <Box
                        key={vehicle.id}
                        sx={{
                          display: 'grid',
                          gridTemplateColumns: { xs: '1fr', sm: 'minmax(150px, 0.8fr) minmax(220px, 1.2fr) auto' },
                          gap: 0.75,
                          alignItems: 'center',
                          p: 0.8,
                          border: '1px solid',
                          borderColor: fit.fits ? 'success.main' : 'divider',
                          borderRadius: 1,
                        }}
                      >
                        <Box>
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>{formatVehicleName(vehicle)}</Typography>
                          <Typography variant="caption" color="text.secondary">
                            {driver ? formatPersonName(driver) : 'Driver not assigned'}
                          </Typography>
                        </Box>
                        <Typography variant="caption" color="text.secondary">
                          {fit.totals.palletCount} pallets / ~{fit.totals.floorPositionsNeeded} floor positions
                          {' • '}{Math.round(fit.totals.weightKg * 2.2046226218).toLocaleString()} lb
                          {fit.blockers[0] ? ` • ${fit.blockers[0].message}` : fit.warnings[0] ? ` • ${fit.warnings[0].message}` : ''}
                        </Typography>
                        <StatusPill label={fit.fits ? 'Fits' : 'Blocked'} tone={fit.fits ? 'success' : 'danger'} />
                      </Box>
                    )) : (
                      <Alert severity="info">Add vehicle cargo profiles to compare this load across the fleet.</Alert>
                    )}
                  </Stack>
                </SurfacePanel>

                <SurfacePanel variant="muted" padding={1}>
                  <Typography variant="subtitle2">Proof of Delivery</Typography>
                  <Stack direction="row" spacing={1} flexWrap="wrap" sx={{ mt: 0.75 }}>
                    <StatusPill label="Required" tone="success" />
                    <StatusPill label="Photo" />
                    <StatusPill label="Signature" />
                  </Stack>
                </SurfacePanel>

                <SurfacePanel variant="muted" padding={1}>
                  <Typography variant="subtitle2">Assignment</Typography>
                  <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mt: 0.85 }}>
                    <TextField
                      size="small"
                      label="Driver"
                      value={focusedDriver ? formatPersonName(focusedDriver) : 'Unassigned'}
                      InputProps={{ readOnly: true }}
                      fullWidth
                    />
                    <TextField
                      size="small"
                      label="Vehicle"
                      value={focusedVehicle ? formatVehicleName(focusedVehicle) : 'Unassigned'}
                      InputProps={{ readOnly: true }}
                      fullWidth
                    />
                  </Stack>
                  <Button
                    variant="contained"
                    fullWidth
                    sx={{ mt: 1 }}
                    onClick={() => focusedJob.id && navigate(`/routing?jobId=${encodeURIComponent(focusedJob.id)}`)}
                  >
                    Update Assignment
                  </Button>
                </SurfacePanel>
              </Stack>
            </Stack>
          ) : (
            <Stack spacing={1} sx={{ p: 1.5 }}>
              <Typography variant="subtitle1">No job selected</Typography>
              <Typography variant="body2" color="text.secondary">
                Select a row to review customer, service, POD, and assignment details.
              </Typography>
            </Stack>
          )}
        </SurfacePanel>
          </DialogContent>
          <DialogActions><Button onClick={() => setInspectedJobId(null)}>Close details</Button></DialogActions>
        </Dialog>
      </Box>

      {selectedJobIds.length > 0 ? (
        <SurfacePanel
          data-testid="jobs-bulk-bar"
          variant="command"
          sx={{
            position: 'sticky',
            bottom: 12,
            zIndex: theme.zIndex.appBar - 1,
            px: 1.2,
            py: 1,
            boxShadow: `0 18px 44px ${alpha(theme.palette.common.black, theme.palette.mode === 'dark' ? 0.44 : 0.18)}`,
          }}
        >
          <Stack direction={{ xs: 'column', lg: 'row' }} justifyContent="space-between" spacing={1} alignItems={{ lg: 'center' }}>
            <Box>
              <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
                {selectedJobIds.length} jobs selected
              </Typography>
              <Button size="small" variant="text" onClick={() => setSelectedJobIds([])}>
                Clear selection
              </Button>
            </Box>
            <Stack direction="row" spacing={1} flexWrap="wrap">
              <Button variant="outlined" startIcon={<Groups2Outlined />} onClick={handleOptimizeSelected}>
                Batch Assign
              </Button>
              <Button variant="outlined" startIcon={<ArchiveOutlined />} onClick={() => void handleArchive()}>
                Archive
              </Button>
              <Button variant="outlined" onClick={handleExport}>
                Export
              </Button>
              <Button variant="outlined" color="error" startIcon={<BlockOutlined />} onClick={() => void handleCancelSelected()}>
                Cancel Jobs
              </Button>
            </Stack>
          </Stack>
        </SurfacePanel>
      ) : null}

      <Dialog className="jobs-dialog" open={dialogOpen} onClose={() => { if (!createInFlight.current) updateUrl({ create: null }); }} fullWidth maxWidth="md">
        <DialogTitle>Create Job</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: 2, pt: 2 }}>
          {createError ? <Alert severity="error">{createError} Your entered details have been kept.</Alert> : null}
          <TextField
            SelectProps={{ MenuProps: { className: "jobs-menu" } }}
            select
            label="Customer"
            value={formData.customerId}
            onChange={(event) => {
              const customer = customers.find((item) => item.id === event.target.value);
              setFormData((current) => ({
                ...current,
                customerId: event.target.value,
                customerName: customer?.name || current.customerName,
                deliveryAddress:
                  typeof customer?.defaultAddress === 'string'
                    ? customer.defaultAddress
                    : typeof customer?.address === 'string'
                      ? customer.address
                      : current.deliveryAddress,
              }));
            }}
          >
            {customers.map((customer) => <MenuItem key={customer.id} value={customer.id}>{customer.name}</MenuItem>)}
          </TextField>
          <TextField label="Customer name" value={formData.customerName} onChange={(event) => setFormData((current) => ({ ...current, customerName: event.target.value }))} />
          <TextField label="Delivery address" multiline minRows={3} value={formData.deliveryAddress} onChange={(event) => setFormData((current) => ({ ...current, deliveryAddress: event.target.value }))} />
          <TextField label="Pickup address" value={formData.pickupAddress} onChange={(event) => setFormData((current) => ({ ...current, pickupAddress: event.target.value }))} />
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5}>
            <TextField
              label="Window start"
              type="datetime-local"
              value={formData.timeWindowStart}
              onChange={(event) => setFormData((current) => ({ ...current, timeWindowStart: event.target.value }))}
              InputLabelProps={{ shrink: true }}
              fullWidth
            />
            <TextField
              label="Window end"
              type="datetime-local"
              value={formData.timeWindowEnd}
              onChange={(event) => setFormData((current) => ({ ...current, timeWindowEnd: event.target.value }))}
              InputLabelProps={{ shrink: true }}
              fullWidth
            />
            <TextField
              label="Service minutes"
              type="number"
              value={formData.estimatedDuration}
              onChange={(event) => setFormData((current) => ({ ...current, estimatedDuration: event.target.value }))}
              fullWidth
            />
          </Stack>
          <Divider />
          <Typography variant="subtitle2">Load fit</Typography>
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5}>
            <TextField label="Pallet count" type="number" value={formData.palletCount} onChange={(event) => setFormData((current) => ({ ...current, palletCount: event.target.value }))} fullWidth />
            <TextField label="Length in" type="number" value={formData.palletLengthIn} onChange={(event) => setFormData((current) => ({ ...current, palletLengthIn: event.target.value }))} fullWidth />
            <TextField label="Width in" type="number" value={formData.palletWidthIn} onChange={(event) => setFormData((current) => ({ ...current, palletWidthIn: event.target.value }))} fullWidth />
            <TextField label="Height in" type="number" value={formData.palletHeightIn} onChange={(event) => setFormData((current) => ({ ...current, palletHeightIn: event.target.value }))} fullWidth />
            <TextField label="Weight each lb" type="number" value={formData.palletWeightLb} onChange={(event) => setFormData((current) => ({ ...current, palletWeightLb: event.target.value }))} fullWidth />
          </Stack>
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5}>
            <FormControlLabel
              control={<Checkbox checked={formData.stackable} onChange={(event) => setFormData((current) => ({ ...current, stackable: event.target.checked }))} />}
              label="Stackable"
            />
            <FormControlLabel
              control={<Checkbox checked={formData.fragile} onChange={(event) => setFormData((current) => ({ ...current, fragile: event.target.checked }))} />}
              label="Fragile / do not double-stack"
            />
            <TextField label="Max stack levels" type="number" value={formData.maxStackLevels} onChange={(event) => setFormData((current) => ({ ...current, maxStackLevels: event.target.value }))} fullWidth />
            <TextField label="Max stack height (in)" type="number" value={formData.maxStackHeightIn} onChange={(event) => setFormData((current) => ({ ...current, maxStackHeightIn: event.target.value }))} fullWidth />
          </Stack>
          <Stack spacing={1} data-testid="additional-pallet-groups">
            <Stack direction="row" justifyContent="space-between" alignItems="center">
              <Box>
                <Typography variant="subtitle2">Additional pallet sizes</Typography>
                <Typography variant="caption" color="text.secondary">Add a group when one stop contains mixed pallet dimensions or handling rules.</Typography>
              </Box>
              <Button
                variant="outlined"
                size="small"
                onClick={() => setFormData((current) => ({
                  ...current,
                  additionalPalletGroups: [
                    ...current.additionalPalletGroups,
                    {
                      id: `pallet-group-${Date.now()}`,
                      label: '',
                      quantity: '1',
                      lengthIn: '48',
                      widthIn: '40',
                      heightIn: '',
                      weightLb: '',
                      stackable: false,
                      fragile: false,
                      maxStackLevels: '',
                    },
                  ],
                }))}
              >
                Add pallet size
              </Button>
            </Stack>
            {formData.additionalPalletGroups.map((group, index) => (
              <SurfacePanel key={group.id} variant="muted" padding={1}>
                <Grid container spacing={1} alignItems="center">
                  <Grid item xs={12} md={3}><TextField label="Group label" value={group.label} onChange={(event) => setFormData((current) => ({ ...current, additionalPalletGroups: current.additionalPalletGroups.map((item, itemIndex) => itemIndex === index ? { ...item, label: event.target.value } : item) }))} fullWidth /></Grid>
                  <Grid item xs={4} md={1.5}><TextField label="Count" type="number" value={group.quantity} onChange={(event) => setFormData((current) => ({ ...current, additionalPalletGroups: current.additionalPalletGroups.map((item, itemIndex) => itemIndex === index ? { ...item, quantity: event.target.value } : item) }))} fullWidth /></Grid>
                  <Grid item xs={4} md={1.5}><TextField label="L in" type="number" value={group.lengthIn} onChange={(event) => setFormData((current) => ({ ...current, additionalPalletGroups: current.additionalPalletGroups.map((item, itemIndex) => itemIndex === index ? { ...item, lengthIn: event.target.value } : item) }))} fullWidth /></Grid>
                  <Grid item xs={4} md={1.5}><TextField label="W in" type="number" value={group.widthIn} onChange={(event) => setFormData((current) => ({ ...current, additionalPalletGroups: current.additionalPalletGroups.map((item, itemIndex) => itemIndex === index ? { ...item, widthIn: event.target.value } : item) }))} fullWidth /></Grid>
                  <Grid item xs={4} md={1.5}><TextField label="H in" type="number" value={group.heightIn} onChange={(event) => setFormData((current) => ({ ...current, additionalPalletGroups: current.additionalPalletGroups.map((item, itemIndex) => itemIndex === index ? { ...item, heightIn: event.target.value } : item) }))} fullWidth /></Grid>
                  <Grid item xs={4} md={1.5}><TextField label="Each lb" type="number" value={group.weightLb} onChange={(event) => setFormData((current) => ({ ...current, additionalPalletGroups: current.additionalPalletGroups.map((item, itemIndex) => itemIndex === index ? { ...item, weightLb: event.target.value } : item) }))} fullWidth /></Grid>
                  <Grid item xs={4} md={1.5}><Button color="error" onClick={() => setFormData((current) => ({ ...current, additionalPalletGroups: current.additionalPalletGroups.filter((_, itemIndex) => itemIndex !== index) }))}>Remove</Button></Grid>
                  <Grid item xs={12}>
                    <Stack direction="row" spacing={1.5} flexWrap="wrap" useFlexGap>
                      <FormControlLabel control={<Checkbox checked={group.stackable} onChange={(event) => setFormData((current) => ({ ...current, additionalPalletGroups: current.additionalPalletGroups.map((item, itemIndex) => itemIndex === index ? { ...item, stackable: event.target.checked } : item) }))} />} label="Stackable" />
                      <FormControlLabel control={<Checkbox checked={group.fragile} onChange={(event) => setFormData((current) => ({ ...current, additionalPalletGroups: current.additionalPalletGroups.map((item, itemIndex) => itemIndex === index ? { ...item, fragile: event.target.checked } : item) }))} />} label="Fragile" />
                      <TextField size="small" label="Max levels" type="number" value={group.maxStackLevels} onChange={(event) => setFormData((current) => ({ ...current, additionalPalletGroups: current.additionalPalletGroups.map((item, itemIndex) => itemIndex === index ? { ...item, maxStackLevels: event.target.value } : item) }))} />
                    </Stack>
                  </Grid>
                </Grid>
              </SurfacePanel>
            ))}
          </Stack>
          <Divider />
          <Typography variant="subtitle2">Vehicle and driver rules</Typography>
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5}>
            <TextField label="Required equipment" value={formData.requiredEquipment} placeholder="liftgate, reefer" onChange={(event) => setFormData((current) => ({ ...current, requiredEquipment: event.target.value }))} fullWidth />
            <TextField label="Required vehicle features" value={formData.requiredVehicleFeatures} placeholder="side door, dock height" onChange={(event) => setFormData((current) => ({ ...current, requiredVehicleFeatures: event.target.value }))} fullWidth />
            <TextField
              SelectProps={{ MenuProps: { className: "jobs-menu" } }}
              select
              label="Required driver"
              value={formData.requiredDriverId}
              onChange={(event) => {
                const requiredDriverId = event.target.value;
                const driver = drivers.find((candidate) => candidate.id === requiredDriverId);
                setFormData((current) => ({
                  ...current,
                  requiredDriverId,
                  requiredDriverName: driver ? formatPersonName(driver) : '',
                }));
              }}
              fullWidth
            >
              <MenuItem value="">No specific driver</MenuItem>
              {drivers.map((driver) => (
                <MenuItem key={driver.id} value={driver.id}>{formatPersonName(driver)}</MenuItem>
              ))}
            </TextField>
            <TextField label="Required driver certifications" value={formData.requiredCertifications} placeholder="hazmat, glass handling" onChange={(event) => setFormData((current) => ({ ...current, requiredCertifications: event.target.value }))} fullWidth />
          </Stack>
          <Grid container spacing={1.5}>
            <Grid item xs={12} md={6}>
              <TextField select label="Only these vehicles" value={formData.allowedVehicleIds} onChange={(event) => setFormData((current) => ({ ...current, allowedVehicleIds: typeof event.target.value === 'string' ? event.target.value.split(',') : event.target.value }))} SelectProps={{ multiple: true, MenuProps: { className: "jobs-menu" } }} fullWidth>
                {vehicles.map((vehicle) => <MenuItem key={vehicle.id} value={vehicle.id}>{formatVehicleName(vehicle)}</MenuItem>)}
              </TextField>
            </Grid>
            <Grid item xs={12} md={6}>
              <TextField select label="Never use these vehicles" value={formData.prohibitedVehicleIds} onChange={(event) => setFormData((current) => ({ ...current, prohibitedVehicleIds: typeof event.target.value === 'string' ? event.target.value.split(',') : event.target.value }))} SelectProps={{ multiple: true, MenuProps: { className: "jobs-menu" } }} fullWidth>
                {vehicles.map((vehicle) => <MenuItem key={vehicle.id} value={vehicle.id}>{formatVehicleName(vehicle)}</MenuItem>)}
              </TextField>
            </Grid>
            <Grid item xs={12} md={6}>
              <TextField select label="Only these drivers" value={formData.allowedDriverIds} onChange={(event) => setFormData((current) => ({ ...current, allowedDriverIds: typeof event.target.value === 'string' ? event.target.value.split(',') : event.target.value }))} SelectProps={{ multiple: true, MenuProps: { className: "jobs-menu" } }} fullWidth>
                {drivers.map((driver) => <MenuItem key={driver.id} value={driver.id}>{formatPersonName(driver)}</MenuItem>)}
              </TextField>
            </Grid>
            <Grid item xs={12} md={6}>
              <TextField select label="Never assign these drivers" value={formData.prohibitedDriverIds} onChange={(event) => setFormData((current) => ({ ...current, prohibitedDriverIds: typeof event.target.value === 'string' ? event.target.value.split(',') : event.target.value }))} SelectProps={{ multiple: true, MenuProps: { className: "jobs-menu" } }} fullWidth>
                {drivers.map((driver) => <MenuItem key={driver.id} value={driver.id}>{formatPersonName(driver)}</MenuItem>)}
              </TextField>
            </Grid>
          </Grid>
          <Divider />
          <Typography variant="subtitle2">Site and handling</Typography>
          <TextField label="Site/access rules" multiline minRows={2} value={formData.siteAccessNotes} onChange={(event) => setFormData((current) => ({ ...current, siteAccessNotes: event.target.value }))} />
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5}>
            <TextField label="Gate / driveway access code" type="password" value={formData.accessCode} onChange={(event) => setFormData((current) => ({ ...current, accessCode: event.target.value }))} helperText="Visible only inside the authenticated route workflow." fullWidth />
            <TextField label="Gate instructions" value={formData.gateInstructions} placeholder="Keypad on the left after the cattle guard" onChange={(event) => setFormData((current) => ({ ...current, gateInstructions: event.target.value }))} fullWidth />
            <TextField SelectProps={{ MenuProps: { className: "jobs-menu" } }} select label="Stop position" value={formData.stopPosition} onChange={(event) => setFormData((current) => ({ ...current, stopPosition: event.target.value as JobFormData['stopPosition'] }))} fullWidth>
              <MenuItem value="any">Optimizer decides</MenuItem>
              <MenuItem value="first">Must be first</MenuItem>
              <MenuItem value="last">Must be last</MenuItem>
            </TextField>
          </Stack>
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5}>
            <FormControlLabel
              control={<Checkbox checked={formData.accessCodeRequired} onChange={(event) => setFormData((current) => ({ ...current, accessCodeRequired: event.target.checked }))} />}
              label="Access code required"
            />
            <FormControlLabel
              control={<Checkbox checked={formData.dockAppointment} onChange={(event) => setFormData((current) => ({ ...current, dockAppointment: event.target.checked }))} />}
              label="Dock appointment"
            />
            <FormControlLabel
              control={<Checkbox checked={formData.liftgateRequired} onChange={(event) => setFormData((current) => ({ ...current, liftgateRequired: event.target.checked }))} />}
              label="Liftgate"
            />
            <FormControlLabel
              control={<Checkbox checked={formData.insideDelivery} onChange={(event) => setFormData((current) => ({ ...current, insideDelivery: event.target.checked }))} />}
              label="Inside delivery"
            />
          </Stack>
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5}>
            <TextField label="Temperature" value={formData.temperatureRequirement} placeholder="ambient, refrigerated, frozen" onChange={(event) => setFormData((current) => ({ ...current, temperatureRequirement: event.target.value }))} fullWidth />
            <TextField label="Hazmat class" value={formData.hazmatClass} onChange={(event) => setFormData((current) => ({ ...current, hazmatClass: event.target.value }))} fullWidth />
            <TextField label="Handling" value={formData.handlingRequirement} placeholder="non-stackable, fragile" onChange={(event) => setFormData((current) => ({ ...current, handlingRequirement: event.target.value }))} fullWidth />
          </Stack>
          <TextField SelectProps={{ MenuProps: { className: "jobs-menu" } }} select label="Priority" value={formData.priority} onChange={(event) => setFormData((current) => ({ ...current, priority: event.target.value }))}>
            <MenuItem value="normal">Normal</MenuItem>
            <MenuItem value="high">High</MenuItem>
            <MenuItem value="urgent">Urgent</MenuItem>
          </TextField>
        </DialogContent>
        <DialogActions>
          <Button disabled={createJobMutation.isPending} onClick={() => updateUrl({ create: null })}>Cancel</Button>
          <Button variant="contained" disabled={createJobMutation.isPending} onClick={() => void handleSubmit()}>
            {createJobMutation.isPending ? 'Creating job…' : 'Create Job'}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog className="jobs-dialog" open={importDialogOpen} onClose={closeImportDialog} fullWidth maxWidth={importReview ? 'sm' : 'md'}>
        <DialogTitle>Import Jobs</DialogTitle>
        {importReview ? (
          <DialogContent>
            <Alert severity="warning">
              <Typography variant="subtitle2" sx={{ mb: 0.5 }}>Review before importing again</Typography>
              {importReview} Check Jobs and upload only rows you confirm are missing.
            </Alert>
          </DialogContent>
        ) : <DialogContent sx={{ display: 'grid', gap: 2, pt: 2 }} aria-busy={importing}>
          <Stack spacing={0.75} alignItems="flex-start">
            <Typography variant="body1">Use one row per job. Include customerName and deliveryAddress, then review the preview before you import.</Typography>
            <Button component="a" href="/downloads/trovan-job-import-template.csv" download size="small">Download CSV template</Button>
            <Typography variant="body2" color="text.secondary">Replace the example rows with your own stops. Up to {MAX_JOBS_PER_IMPORT} jobs per file, 512 KB maximum.</Typography>
          </Stack>
          <Box component="details">
            <Typography component="summary" sx={{ cursor: 'pointer' }}>Optional columns and JSON format</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>You can include time windows, service duration, load dimensions, equipment and handling requirements. Supply deliveryLat and deliveryLng together, or pickupLat and pickupLng together. For JSON, use an array of jobs; deliveryLocation and pickupLocation each take lat and lng.</Typography>
          </Box>
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5} alignItems={{ md: 'center' }}>
            <Button variant="outlined" disabled={importing} onClick={() => fileInputRef.current?.click()}>Choose file</Button>
            <Typography variant="body2" color="text.secondary">
              {importFileName ? `${importFileName} • ${importCandidates.length} ${importCandidates.length === 1 ? 'row' : 'rows'} ready` : 'No file selected yet.'}
            </Typography>
          </Stack>
          {importError ? <Alert severity="error">{importError}</Alert> : null}
          {importCandidates.length > 0 ? (
            <SurfacePanel variant="muted" data-testid="jobs-import-preview">
              <Typography variant="subtitle1" sx={{ mb: 1 }}>Preview</Typography>
              <Stack spacing={1}>
                {importCandidates.slice(0, 5).map((candidate, index) => (
                  <Box key={`${candidate.customerName}-${candidate.deliveryAddress}-${index}`}>
                    <Typography variant="body2" sx={{ fontWeight: 500 }}>{candidate.customerName}</Typography>
                    <Typography variant="caption" color="text.secondary">
                      {candidate.deliveryAddress} • {candidate.priority} • {candidate.status} • {candidate.routingRequirements?.load?.palletCount || 0} pallets
                      {candidate.deliveryLocation || candidate.pickupLocation ? ' • Coordinates supplied' : ''}
                    </Typography>
                  </Box>
                ))}
                {importCandidates.length > 5 ? (
                  <Typography variant="caption" color="text.secondary">+ {importCandidates.length - 5} more rows</Typography>
                ) : null}
              </Stack>
            </SurfacePanel>
          ) : null}
        </DialogContent>}
        <DialogActions>
          {importReview ? (
            <Button
              ref={importReviewButton}
              variant="contained"
              disableRipple
              sx={{ '&:focus': { outline: '2px solid', outlineColor: 'text.primary', outlineOffset: 2 } }}
              onClick={handleReviewImport}
            >
              Review Jobs
            </Button>
          ) : <>
            <Button disabled={importing} onClick={closeImportDialog}>Cancel</Button>
            <Button variant="contained" onClick={() => void handleImportJobs()} disabled={importing || !importCandidates.length}>
              {importing ? 'Importing…' : 'Import jobs'}
            </Button>
          </>}
        </DialogActions>
      </Dialog>

      <Dialog className="jobs-dialog" open={moreFiltersOpen} onClose={() => setMoreFiltersOpen(false)} fullWidth maxWidth="sm">
        <DialogTitle>Filter jobs</DialogTitle>
        <DialogContent className="jobs-filter-fields" sx={{ display: 'grid', gap: 2, pt: 2 }}>
          <TextField
            SelectProps={{ MenuProps: { className: "jobs-menu" } }}
            select
            size="small"
            label="Status"
            value={statusFilter}
            onChange={(event) => updateQueueParams({ status: event.target.value as StatusFilter })}
            sx={{ width: { xs: '100%', md: 150 } }}
          >
            <MenuItem value="all">Status ({queueCounts.all})</MenuItem>
            <MenuItem value="pending">Pending</MenuItem>
            <MenuItem value="assigned">Assigned</MenuItem>
            <MenuItem value="in_progress">In progress</MenuItem>
            <MenuItem value="completed">Completed</MenuItem>
          </TextField>
          <TextField
            SelectProps={{ MenuProps: { className: "jobs-menu" } }}
            select
            size="small"
            label="Priority"
            value={priorityFilter}
            onChange={(event) => updateQueueParams({ priority: event.target.value as PriorityFilter })}
            sx={{ width: { xs: '100%', md: 150 } }}
          >
            <MenuItem value="all">Priority (All)</MenuItem>
            <MenuItem value="low">Low</MenuItem>
            <MenuItem value="normal">Normal</MenuItem>
            <MenuItem value="high">High</MenuItem>
            <MenuItem value="urgent">Urgent</MenuItem>
          </TextField>
          <TextField
            SelectProps={{ MenuProps: { className: "jobs-menu" } }}
            select
            size="small"
            label="Date"
            value={activeFilter === 'today' ? 'today' : 'all'}
            onChange={(event) => updateQueueParams({ filter: event.target.value === 'today' ? 'today' : 'all' })}
            sx={{ width: { xs: '100%', md: 180 } }}
          >
            <MenuItem value="all">All dates</MenuItem>
            <MenuItem value="today">Today</MenuItem>
          </TextField>
          <TextField
            SelectProps={{ MenuProps: { className: "jobs-menu" } }}
            select
            size="small"
            label="Service Type"
            value={serviceTypeFilter}
            onChange={(event) => setServiceTypeFilter(event.target.value as ServiceTypeFilter)}
            sx={{ width: { xs: '100%', md: 170 } }}
          >
            <MenuItem value="all">Service Type (All)</MenuItem>
            <MenuItem value="delivery">Delivery</MenuItem>
            <MenuItem value="special">Special handling</MenuItem>
          </TextField>
          <TextField
            SelectProps={{ MenuProps: { className: "jobs-menu" } }}
            select
            size="small"
            label="Time Window"
            value={timeWindowFilter}
            onChange={(event) => setTimeWindowFilter(event.target.value as TimeWindowFilter)}
            sx={{ width: { xs: '100%', md: 170 } }}
          >
            <MenuItem value="all">Time Window (All)</MenuItem>
            <MenuItem value="set">Window set</MenuItem>
            <MenuItem value="missing">Missing window</MenuItem>
          </TextField>
          <TextField
            SelectProps={{ MenuProps: { className: "jobs-menu" } }}
            select
            size="small"
            label="Assignment"
            value={assignmentFilter}
            onChange={(event) => updateQueueParams({ assignment: event.target.value as AssignmentFilter })}
            sx={{ width: { xs: '100%', md: 160 } }}
          >
            <MenuItem value="all">All jobs</MenuItem>
            <MenuItem value="assigned">Assigned</MenuItem>
            <MenuItem value="unassigned">Unassigned</MenuItem>
          </TextField>
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => {
              setServiceTypeFilter('all');
              setTimeWindowFilter('all');
              updateUrl({ filter: 'all', q: null, status: null, priority: null, assignment: null, view: null });
            }}
          >
            Clear filters
          </Button>
          <Button variant="contained" onClick={() => setMoreFiltersOpen(false)}>
            Show jobs
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog className="jobs-dialog" open={savedViewsOpen} onClose={() => updateUrl({ views: null })} fullWidth maxWidth="sm">
        <DialogTitle>Saved Views</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: 2, pt: 2 }}>
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5}>
            <TextField
              label="View name"
              value={savedViewName}
              onChange={(event) => setSavedViewName(event.target.value)}
              fullWidth
              placeholder="Morning dispatch review"
            />
            <Button variant="contained" onClick={handleSaveCurrentView}>Save current view</Button>
          </Stack>
          {savedViews.length === 0 ? (
            <Typography variant="body2" color="text.secondary">
              Save a queue state to reopen it with the same search and filters later.
            </Typography>
          ) : (
            <Stack spacing={1.25}>
              {savedViews.map((view) => (
                <SurfacePanel key={view.id} sx={{ bgcolor: view.id === activeViewId ? 'rgba(250, 241, 234, 0.72)' : undefined }}>
                  <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" spacing={1.5}>
                    <Box>
                      <Typography variant="subtitle1">{view.name}</Typography>
                      <Typography variant="body2" color="text.secondary">
                        {view.params.filter} • {view.params.status} • {view.params.priority} • {view.params.assignment}
                        {view.params.q ? ` • ${view.params.q}` : ''}
                      </Typography>
                    </Box>
                    <Stack direction="row" spacing={1}>
                      <Button variant="outlined" onClick={() => handleApplyView(view)}>Apply</Button>
                      <Button variant="text" color="error" onClick={() => handleDeleteView(view.id)}>Delete</Button>
                    </Stack>
                  </Stack>
                </SurfacePanel>
              ))}
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => updateUrl({ views: null })}>Close</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
