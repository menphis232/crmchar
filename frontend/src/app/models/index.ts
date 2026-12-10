export interface PageBlock {
  id: string;
  type: 'hero' | 'text' | 'gallery' | 'services' | 'form' | 'stats' | 'reviews' | 'tracker';
  region?: 'main' | 'sidebar';
  data: any;
}

export interface PageBuilderConfig {
  theme: {
    primaryColor?: string;
    fontFamily?: string;
    buttonTextColor?: string;
  };
  blocks: PageBlock[];
}

export interface User {
  id: string;
  email: string;
  role: 'gestor' | 'concesionaria' | 'cliente' | 'admin' | 'perito';
  name: string;
  status?: 'active' | 'pending_payment' | 'deactivated' | string;
  payment_failed_count?: number;
  parent_id?: string;
  permissions?: string[];
  avatar_url?: string;
  terms_accepted_at?: string | null;
  privacy_accepted_at?: string | null;
  last_seen_at?: string | null;
  needsLegalAcceptance?: boolean;
  impersonatedBy?: string;
  impersonatorName?: string;
  logo_url?: string;
  pdf_settings?: {
    layout: string[];
    primaryColor?: string;
    footerText?: string;
    logoUrl?: string | null;
  };
  google_analytics_id?: string;
  stripe_secret_key?: string;
  stripe_public_key?: string;
  stripe_price_id?: string;
  stripe_price_id_gestor?: string;
  mp_access_token?: string;
  mp_public_key?: string;
  page_builder_config?: PageBuilderConfig;
  ai_provider?: 'gemini' | 'openai';
  ai_api_key?: string;
  chatbot_bg_color?: string;
  chatbot_btn_color?: string;
  chatbot_text_color?: string;
  panel_assistant_enabled?: boolean | number;
  panel_assistant_name?: string;
  panel_assistant_position?: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
  panel_assistant_bg_color?: string;
  panel_assistant_btn_color?: string;
  panel_assistant_text_color?: string;
  panel_assistant_font?: string;
  panel_assistant_prompt?: string;
  ai_training?: AiTraining | null;
  chat_ai_auto_reply_enabled?: boolean | number;
  chat_ai_inactivity_minutes?: number;
  slug?: string;
  description?: string;
  phone?: string;
  profile_type?: 'fisica' | 'moral' | string | null;
  address?: string;
  map_embed_url?: string;
  crm_stages?: { id: string; label: string; isPayment?: boolean }[];
}

/** Conocimiento que el gestor le enseña a su IA: lo usan el chatbot público y la IA del chat de trámites. */
export interface AiTraining {
  about: string;
  coverage: string;
  hours: string;
  payments: string;
  rules: string;
  faqs: { q: string; a: string }[];
}

export type AutoStatus = 'draft' | 'published' | 'baja';

export interface Auto {
  id: string;
  userId?: string;
  make: string;
  model: string;
  year: number;
  price: number;
  specialPrice?: number | null;
  verified?: boolean;
  mileage: number;
  transmission?: string;
  location?: string;
  description?: string;
  imageUrl?: string;
  images?: string[];
  videoUrl?: string | null;
  dealerName?: string;
  dealerSlug?: string;
  dealerLogoUrl?: string | null;
  dealerPhone?: string | null;
  whatsapp?: string | null;
  status?: AutoStatus;
  active?: boolean;
  google_analytics_id?: string;
  page_builder_config?: PageBuilderConfig;
  createdAt?: string;
}

export interface AutoPrivateDocument {
  id: string;
  autoId: string;
  label: string;
  fileUrl: string;
  fileName?: string | null;
  notes?: string | null;
  createdAt?: string;
}

export interface AutoInquiry {
  id: string;
  clientName: string;
  clientEmail?: string;
  clientPhone?: string;
  message: string;
  status: 'nuevo' | 'respondido';
  reply?: string;
  createdAt?: string;
  make?: string;
  model?: string;
  autoId?: string;
}

export interface DealerReview {
  id: string;
  author: string;
  rating: number;
  comment: string;
  createdAt?: string;
}

export interface ConcesionariaDashboard {
  published: number;
  draft: number;
  baja: number;
  inquiriesNew: number;
  rating: number;
  reviewCount: number;
}

export interface CustomBlock {
  type: 'banner' | 'notice' | 'html';
  text: string;
  visible: boolean;
}

export interface SiteSettings {
  pageKey?: string;
  pageTitle?: string;
  pageSubtitle?: string;
  panelTitle?: string;
  welcomeMessage?: string;
  primaryColor?: string;
  accentColor?: string;
  backgroundColor?: string;
  sidebarBg?: string;
  cardBg?: string;
  fontFamily?: string;
  displayFont?: string;
  titleSize?: string;
  subtitleSize?: string;
  cardRadius?: string;
  customBlocks?: CustomBlock[];
  /** Banner promocional (panel cliente) — legacy / primer banner */
  promoBannerEnabled?: boolean;
  promoBannerImage?: string;
  promoBannerImageDesktop?: string;
  promoBannerImageMobile?: string;
  promoBannerLink?: string;
  promoBannerTitle?: string;
  promoBannerTitleColor?: string;
  promoBannerTitleSize?: 'sm' | 'md' | 'lg' | 'xl';
  promoBannerTitleAlign?: 'left' | 'center' | 'right';
  promoBannerTitleVAlign?: 'top' | 'center' | 'bottom';
  promoBannerTitlePlacement?: 'overlay' | 'below';
  promoBannerAlt?: string;
  /** Varios banners con audiencia (TVM) */
  promoBanners?: ClientPromoBanner[];
}

export type ClientPromoAudiencePurchased = 'any' | 'yes' | 'no';
export type ClientPromoAudienceMode = 'all' | 'filtered';

export interface ClientPromoBanner {
  id: string;
  enabled: boolean;
  imageDesktop: string;
  imageMobile: string;
  link: string;
  title: string;
  subtitle: string;
  titleColor: string;
  titleSize: 'sm' | 'md' | 'lg' | 'xl';
  titleAlign: 'left' | 'center' | 'right';
  titleVAlign: 'top' | 'center' | 'bottom';
  titlePlacement: 'overlay' | 'below';
  alt: string;
  sortOrder: number;
  audienceMode: ClientPromoAudienceMode;
  audienceUserIds: string[];
  audienceStates: string[];
  audienceServiceNames: string[];
  audiencePurchased: ClientPromoAudiencePurchased;
}

export interface ClientPromoBannerDto {
  id?: string;
  promoBannerEnabled?: boolean;
  promoBannerImage?: string;
  promoBannerImageDesktop?: string;
  promoBannerImageMobile?: string;
  promoBannerLink?: string;
  promoBannerTitle?: string;
  promoBannerSubtitle?: string;
  promoBannerTitleColor?: string;
  promoBannerTitleSize?: 'sm' | 'md' | 'lg' | 'xl';
  promoBannerTitleAlign?: 'left' | 'center' | 'right';
  promoBannerTitleVAlign?: 'top' | 'center' | 'bottom';
  promoBannerTitlePlacement?: 'overlay' | 'below';
  promoBannerAlt?: string;
}

export interface ManagedUser {
  id: string;
  email: string;
  name: string;
  role: 'gestor' | 'concesionaria' | 'cliente';
  createdAt?: string;
  gestorId?: string;
  slug?: string;
  location?: string;
  state?: string;
  rating?: number;
  autosCount?: number;
  registrationSource?: string | null;
  registrationLabel?: string | null;
  isNewSelfRegistration?: boolean;
}

export interface SupportThread {
  id: string;
  email: string;
  name: string;
  role: 'gestor' | 'concesionaria' | 'cliente';
  createdAt?: string;
  lastMessage?: string | null;
  lastAt?: string | null;
  unread: number;
}

export interface SupportMessage {
  id: string;
  clientId: string;
  senderId: string;
  message?: string | null;
  fileUrl?: string | null;
  isRead?: boolean | number;
  createdAt?: string;
  senderName?: string;
  senderRole?: string;
}

export interface KnowledgePost {
  id: string;
  type: 'video' | 'article' | 'link';
  title: string;
  body?: string;
  coverUrl?: string | null;
  externalUrl?: string | null;
  isPublished: boolean;
  sortOrder: number;
  likesCount: number;
  likedByMe?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface KnowledgeFeedPage {
  items: KnowledgePost[];
  page: number;
  limit: number;
  total: number;
  hasMore: boolean;
}

export interface PushCampaign {
  id: string;
  title: string;
  body: string;
  url?: string | null;
  audienceType: string;
  audienceValue?: string | null;
  recipients: number;
  onesignalId?: string | null;
  createdAt?: string;
}

export interface AdminStats {
  totals: {
    users: number;
    gestores: number;
    concesionarias: number;
    autosPublished: number;
    autosDraft: number;
    autosBaja: number;
    inquiries: number;
    dealerReviews: number;
  };
  topGestores: { name: string; rating: number; tramitesCount: number; state: string }[];
  topDealers: { name: string; autosCount: number; avgRating: number }[];
}

export interface AnalyticsConfig {
  connected: boolean;
  measurementId: string | null;
  propertyId: string | null;
  connectedEmail: string | null;
  googleClientId?: string | null;
  hasClientSecret?: boolean;
  oauthConfigured?: boolean;
  oauthRedirectUri?: string;
}

export interface GaProperty {
  propertyId: string;
  displayName: string;
  accountName: string;
}

export interface AnalyticsDashboard {
  connected: boolean;
  needsProperty?: boolean;
  periodDays?: number;
  overview?: { sessions: number; activeUsers: number; screenPageViews: number };
  devices?: { device: string; sessions: number; activeUsers: number }[];
  topPages?: { path: string; views: number }[];
  daily?: { date: string; sessions: number }[];
}

export interface Gestor {
  id: string;
  slug: string;
  name: string;
  location: string;
  state: string;
  bannerUrl?: string;
  photoUrl?: string;
  logoUrl?: string;
  rating: number;
  reviewCount?: number;
  tramitesCount: number;
  experienceYears?: number;
  bio?: string;
  whatsapp?: string;
  schedule?: string;
  phone?: string;
  address?: string;
  mapEmbedUrl?: string;
  galleryImages?: string[];
  google_analytics_id?: string;
  page_builder_config?: PageBuilderConfig;
  chatbot_bg_color?: string;
  chatbot_btn_color?: string;
  chatbot_text_color?: string;
  services?: GestorService[];
  reviews?: GestorReview[];
  solicitudes?: Solicitud[];
  publicUrl?: string;
  /** Solo consultoría TVM: puede editar el banner del panel cliente */
  canManageClientPromoBanner?: boolean;
  googlePlaceId?: string | null;
  googleRating?: number | null;
  googleReviewCount?: number | null;
  googleMapsUrl?: string | null;
  googleSyncError?: string | null;
  googleReviewsEmbed?: string | null;
}

export interface GestorService {
  id: string;
  name: string;
  timeEstimate: string;
  price: number | null;
  imageUrl?: string | null;
  /** Visible en la ficha pública. false = solo panel / clientes exclusivos. */
  isPublic?: boolean;
  required_documents?: string[];
  includes?: string[];
  bonus?: string[];
}

export interface GestorReview {
  id: string;
  author: string;
  rating: number;
  comment: string;
  createdAt?: string;
  source?: 'google' | 'manual' | string;
  relativeTime?: string | null;
}

export interface Solicitud {
  id: string;
  clientName: string;
  serviceName: string;
  location?: string;
  status: 'nuevo' | 'en_proceso' | 'completado';
  createdAt?: string;
}

export interface StateFilter {
  state: string;
  count: number;
}

export interface MakeFilter {
  make: string;
  count: number;
}

export interface CrmContactsPage {
  contacts: CrmContact[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  tramiteOptions: string[];
}

export interface CrmContact {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  whatsapp?: string;
  source?: string;
  notes?: string;
  residenceState?: string;
  personType?: 'fisica' | 'moral' | string;
  rfc?: string | null;
  razonSocial?: string | null;
  fiscalStreet?: string | null;
  fiscalExtNumber?: string | null;
  fiscalIntNumber?: string | null;
  fiscalColony?: string | null;
  fiscalZip?: string | null;
  fiscalCity?: string | null;
  fiscalCountry?: string | null;
  accountHolder?: string | null;
  jobTitle?: string | null;
  empresaUserId?: string | null;
  peritoId?: string | null;
  peritoName?: string | null;
  peritoAssignedAt?: string | null;
  vehicleCount?: number;
  plates?: string;
  engomados?: string[];
  vehicles?: {
    plate: string;
    engomado: string | null;
    state?: string | null;
    insuranceExpiry?: string | null;
    insuranceExpired?: boolean;
  }[];
  tramites?: string;
  dealCount?: number;
  createdAt?: string;
  /** Origen de la cuenta de panel: self | gestor | lead */
  registrationSource?: string | null;
  /** Etiqueta lista para UI: Usuario nuevo / Registro propio */
  registrationLabel?: string | null;
  clientUserCreatedAt?: string | null;
}

export interface CrmContactVehicle {
  id: string;
  contactId: string;
  plate: string;
  circulationCardName?: string | null;
  /** Día de restricción configurado por el gestor dueño del contacto (vista de cliente). */
  circulationRestrictionDay?: string | null;
  make?: string;
  model?: string;
  year?: number | null;
  vehicleType?: 'auto' | 'moto';
  state?: string;
  engomadoColor?: string;
  vehicleNotes?: string;
  insuranceExpiry?: string | null;
  insuranceExpired?: boolean;
  tenenciaStatus?: 'si' | 'no' | 'pendiente' | string | null;
  tenenciaYear?: number | null;
  verificationHologram?: string | null;
  nextVerificationDate?: string | null;
  verificationMonth?: number | null;
  verificationStatus?: 'due' | 'soon' | 'overdue' | 'ok' | 'unknown';
  verificationLabel?: string;
  createdAt?: string;
  documents?: CrmContactVehicleDocument[];
}

export interface CrmContactVehicleDocument {
  id: string;
  vehicleId: string;
  label?: string;
  fileName: string;
  fileUrl: string;
  createdAt?: string;
}

export interface CrmVerificationAlert extends CrmContactVehicle {
  contactName: string;
  contactPhone?: string;
  contactEmail?: string;
}

export interface CrmDeal {
  id: string;
  dealType: 'tramite' | 'venta_auto';
  title: string;
  stage: string;
  estimatedValue: number;
  internalNotes?: string;
  lostReason?: string;
  firstResponseAt?: string;
  contactId?: string;
  refType?: string;
  refId?: string;
  autoId?: string;
  stageChangedAt?: string;
  createdAt?: string;
  paymentStatus?: 'unpaid' | 'paid';
  paymentSessionId?: string;
  contact?: CrmContact;
  clientMessage?: string;
  clientReply?: string;
  make?: string;
  model?: string;
  /** Vehículo del cliente asociado al trámite */
  vehicleId?: string | null;
  vehiclePlate?: string | null;
  vehicleMake?: string | null;
  vehicleModel?: string | null;
  vehicleYear?: number | null;
  vehicleState?: string | null;
  vehicleEngomado?: string | null;
  vehicleLabel?: string | null;
  /** Lista de vehículos del contacto (GET deal) para el selector y ficha */
  contactVehicles?: Array<{
    id: string;
    plate: string;
    make?: string | null;
    model?: string | null;
    year?: number | null;
    vehicleType?: 'auto' | 'moto' | null;
    state?: string | null;
    engomadoColor?: string | null;
    circulationCardName?: string | null;
    vehicleNotes?: string | null;
    insuranceExpiry?: string | null;
    insuranceExpired?: boolean;
    tenenciaStatus?: string | null;
    tenenciaYear?: number | null;
    verificationHologram?: string | null;
    nextVerificationDate?: string | null;
    verificationStatus?: string | null;
    verificationLabel?: string | null;
    documents?: CrmContactVehicleDocument[];
  }>;
  daysInStage?: number;
  activities?: CrmActivity[];
  tasks?: CrmTask[];

  // Financial fields (Phase 3.1)
  downPayment?: number;
  tradeInValue?: number;
  termMonths?: number;
  trackingCode?: string;

  // Asignación a vendedor
  assignedTo?: string | null;
  assignedToName?: string | null;
  assignedAt?: string | null;
  closedBy?: string | null;
  closedByName?: string | null;

  // Flujo perito
  peritoId?: string | null;
  peritoName?: string | null;
  peritoStage?: string | null;
  peritoPolizaStatus?: 'pendiente' | 'pagado';
  peritoServiceCost?: number | null;
  peritoServicePaid?: 'pendiente' | 'pagado';
  peritoServiceReceiptUrl?: string | null;
  peritoServiceReceiptName?: string | null;
  /** Archivos que sube el perito (póliza / trámite listo). */
  peritoUploads?: Array<{
    id: string;
    docType: string;
    fileUrl: string;
    fileName?: string | null;
    createdAt?: string;
  }>;
  peritoAssignedAt?: string | null;
  peritoCompletedAt?: string | null;
  /** Estado mexicano del trámite (etiqueta para perito). */
  procedureState?: string | null;
  /** Nombre a quién queda el trámite (puede diferir del cliente). */
  procedureHolderName?: string | null;
}

export interface PeritoAccount {
  id: string;
  email: string | null;
  phone: string | null;
  name: string;
  createdAt?: string;
  lastSeenAt?: string | null;
  hasLoggedIn?: boolean;
  online?: boolean;
}

export interface PeritoPerformance {
  id: string;
  name: string;
  email: string;
  totalAssigned: number;
  completedSuccess: number;
  inProgress: number;
}

export interface PeritoOverviewItem {
  id: string;
  title: string;
  estimatedValue: number;
  peritoId: string;
  peritoName: string;
  peritoStage: string;
  peritoStageLabel: string;
  peritoPolizaStatus: 'pendiente' | 'pagado';
  peritoServiceCost?: number | null;
  peritoServicePaid?: 'pendiente' | 'pagado';
  peritoServiceReceiptUrl?: string | null;
  peritoServiceReceiptName?: string | null;
  peritoAssignedAt?: string | null;
  peritoCompletedAt?: string | null;
}

export interface PeritoOverviewResponse {
  items: PeritoOverviewItem[];
  totals: { pendiente: number; pagado: number };
  page: number;
  limit: number;
  total: number;
  pages: number;
}

export interface PeritoDeal {
  id: string;
  title: string;
  peritoStage: string;
  estimatedValue: number;
  internalNotes?: string | null;
  peritoPolizaStatus: 'pendiente' | 'pagado';
  peritoServiceCost?: number | null;
  peritoServicePaid?: 'pendiente' | 'pagado';
  peritoServiceReceiptUrl?: string | null;
  peritoServiceReceiptName?: string | null;
  peritoAssignedAt?: string | null;
  peritoCompletedAt?: string | null;
  contactName?: string | null;
  procedureState?: string | null;
  procedureHolderName?: string | null;
  serviceImageUrl?: string | null;
  /** Solo si el trámite tiene vehículo asociado */
  vehicleId?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface PeritoAssignedVehicle {
  id: string;
  plate: string;
  make?: string | null;
  model?: string | null;
  year?: number | null;
  vehicleType?: 'auto' | 'moto' | null;
  state?: string | null;
  engomadoColor?: string | null;
  circulationCardName?: string | null;
  vehicleNotes?: string | null;
  insuranceExpiry?: string | null;
  insuranceExpired?: boolean;
  tenenciaStatus?: string | null;
  tenenciaYear?: number | null;
  verificationHologram?: string | null;
  nextVerificationDate?: string | null;
  verificationStatus?: string | null;
  verificationLabel?: string | null;
}

export interface PeritoDealDetail {
  deal: PeritoDeal;
  /** Ficha del vehículo asignado al trámite (null si no hay) */
  assignedVehicle?: PeritoAssignedVehicle | null;
  documents: {
    gestor: { id: string; fileName: string; fileUrl: string; notes?: string; docKind?: string; createdAt?: string }[];
    client: {
      id: string;
      documentType: string;
      fileUrl: string;
      status?: string;
      createdAt?: string;
      source?: string;
      vehiclePlate?: string | null;
    }[];
    vehicle?: {
      id: string;
      documentType: string;
      fileUrl: string;
      fileName?: string;
      createdAt?: string;
      vehiclePlate?: string | null;
    }[];
  };
  uploads: { id: string; docType: string; fileUrl: string; fileName?: string; createdAt?: string }[];
  notes: { id: string; note: string; createdAt?: string }[];
  stageLabels: Record<string, string>;
}

export interface PeritoAssignOption {
  id: string;
  name: string;
}

export interface CrmTeamMember {
  id: string;
  email: string;
  name: string;
  permissions?: string[];
  created_at?: string;
}

export interface CrmTeamPerformance {
  id: string;
  name: string;
  email: string;
  isOwner: boolean;
  dealsClosed: number;
  revenueClosed: number;
  assignedActive: number;
}

export interface CrmQuoteItem {
  description: string;
  price: number;
}

export interface QuoteCheckItemPayload {
  text: string;
  checked: boolean;
}

export interface CrmQuote {
  id: string;
  deal_id: string;
  user_id: string;
  items: CrmQuoteItem[];
  includes_list?: QuoteCheckItemPayload[];
  requirements_list?: QuoteCheckItemPayload[];
  bonus_list?: QuoteCheckItemPayload[];
  total: number;
  valid_until: string;
  status: 'draft' | 'sent' | 'accepted' | 'rejected';
  pdf_url?: string;
  created_at?: string;
}

export interface CrmDocument {
  id: string;
  deal_id: string;
  file_name: string;
  file_url: string;
  notes?: string | null;
  doc_kind?: 'attachment' | 'cotizacion' | 'entrega' | 'envio';
  created_at?: string;
}

export interface CrmTask {
  id: string;
  dealId: string;
  title: string;
  dueAt: string;
  completed: boolean;
  createdAt?: string;
  dealTitle?: string;
  contactName?: string;
}

export interface CrmTodayInbox {
  overdueTasks: CrmTask[];
  todayTasks: CrmTask[];
  stalledDeals: CrmDeal[];
  uncontactedDeals: CrmDeal[];
}

export interface CrmContact360 {
  contact: CrmContact;
  deals: CrmDeal[];
  activities: (CrmActivity & { dealTitle?: string; dealId?: string })[];
  tasks: CrmTask[];
  vehicles: CrmContactVehicle[];
}

export const LOST_REASONS = [
  'Precio alto',
  'Eligió otro proveedor',
  'No respondió',
  'No califica / canceló',
  'Otro',
] as const;

export interface CrmActivity {
  id: string;
  activityType: 'note' | 'stage_change' | 'message';
  content: string;
  createdAt?: string;
}

export interface CrmDashboard {
  totals: {
    total: number;
    active: number;
    won: number;
    lost: number;
    stalled: number;
    pipelineValue: number;
    newThisWeek: number;
    conversionRate: number;
    uncontacted: number;
    tasksOverdue: number;
    tasksDueToday: number;
    avgFirstResponseHours: number | null;
  };
  byStage: Record<string, number>;
  stages: string[];
  stageLabels: Record<string, string>;
  lostReasons?: string[];
}

export interface MessageTemplate {
  id: string;
  name: string;
  content: string;
  templateCategory: 'tramite' | 'venta';
}

export const TRAMITE_STAGES = ['nuevo', 'contactado', 'en_tramite', 'documentacion', 'completado', 'perdido'] as const;
export const VENTA_STAGES = ['lead_nuevo', 'contactado', 'interesado', 'visita', 'negociacion', 'vendido', 'perdido'] as const;

export interface FinTransaction {
  id: string;
  user_id: string;
  deal_id?: string;
  deal_title?: string;
  vehicle_label?: string;
  contact_name?: string;
  contact_phone?: string;
  contact_email?: string;
  type: 'income' | 'expense';
  amount: number;
  description: string;
  referencia?: string;
  category: string;
  payment_method?: string;
  date: string;
  created_at?: string;
}

export interface FinTransactionsPage {
  items: FinTransaction[];
  total: number;
  page: number;
  limit: number;
  pages: number;
}

export interface FinFilterOptions {
  deals: { id: string; title: string }[];
  methods: string[];
}

export interface FinPendingLink {
  id: string | null;
  auto_id?: string | null;
  title: string;
  estimated_value?: number;
  paid_amount?: number;
  item_type?: 'vehicle' | 'lead';
}

export interface FinDashboard {
  totalIncome: number;
  totalExpense: number;
  netBalance: number;
  monthIncome: number;
  monthExpense: number;
  monthBalance: number;
  projectedIncome: number;
  /** Valor estimado de trámites cerrados (informativo; no suma al balance). */
  completedDealsValue?: number;
  /** Suma de ingresos por método; debe coincidir con totalIncome. */
  methodIncome?: number;
  byMethod?: Record<string, number>;
}

export interface FinPaymentConfig {
  methods: string[];
}

export const FIN_ALL_METHODS = [
  { id: 'efectivo', label: 'Efectivo', icon: '💵', color: '#22c55e' },
  { id: 'transferencia', label: 'Transferencia', icon: '🏦', color: '#3b82f6' },
  { id: 'mercadopago', label: 'MercadoPago', icon: '💳', color: '#a855f7' },
  { id: 'cortesia', label: 'Cortesía', icon: '🎁', color: '#f59e0b' },
  { id: 'stripe', label: 'Stripe', icon: '⚡', color: '#6366f1' },
] as const;

export interface DealerProfile {
  id: string;
  slug: string;
  name: string;
  logoUrl?: string;
  description?: string;
  phone?: string;
  address?: string;
  mapEmbedUrl?: string;
  rating?: number;
  reviewCount?: number;
  reviews?: DealerReview[];
  autosCount?: number;
  hasAi: boolean;
  chatbot_bg_color?: string;
  chatbot_btn_color?: string;
  chatbot_text_color?: string;
}

export interface BillingSummary {
  hasSubscription: boolean;
  status: string;
  stripeSubscriptionStatus?: string | null;
  paymentFailedCount?: number;
  planAmount: number | null;
  planCurrency: string;
  planInterval: string | null;
  lastPaymentDate: string | null;
  nextInvoiceDate: string | null;
  accessUntilDate?: string | null;
  cancelAtPeriodEnd: boolean;
  canCancel?: boolean;
  canReactivate?: boolean;
  canResubscribe?: boolean;
}

export interface BillingInvoice {
  id: string;
  number: string | null;
  amount: number;
  currency: string;
  status: string;
  paidAt: string | null;
  createdAt: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  pdfUrl: string | null;
  hostedUrl: string | null;
}

export interface BillingPaymentMethod {
  id: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  isDefault: boolean;
}
