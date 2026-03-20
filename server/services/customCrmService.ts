import crypto from 'crypto';
import { CustomCrmSettings, CustomCrmFieldMapping, CrmStoreCredential } from '@shared/schema';
import { decrypt } from './encryptionService';

function validateUrl(baseUrl: string, endpoint: string): { valid: boolean; error?: string; fullUrl: string } {
  const fullUrl = `${baseUrl}${endpoint}`;
  try {
    const parsed = new URL(fullUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { valid: false, error: 'Only HTTP/HTTPS protocols are allowed', fullUrl };
    }
    const hostname = parsed.hostname.toLowerCase();
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '0.0.0.0' || hostname === '::1' || hostname.endsWith('.local') || hostname.startsWith('10.') || hostname.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)) {
      return { valid: false, error: 'Private/internal network addresses are not allowed', fullUrl };
    }
    return { valid: true, fullUrl };
  } catch {
    return { valid: false, error: 'Invalid URL format', fullUrl };
  }
}

export interface DocumentFile {
  url: string;
  fileName?: string;
  mimeType?: string;
}

export interface CustomCrmLeadContext {
  lead: {
    customerName?: string | null;
    customerEmail?: string | null;
    customerPhone?: string | null;
    loanAmount?: string | null;
    address?: string | null;
    loanType?: string | null;
    senderPhone?: string | null;
  };
  extracted?: Record<string, string | null>;
  documents?: Record<string, DocumentFile[]>;
  storeCredential?: CrmStoreCredential;
}

export function resolveFieldValue(
  sourceType: string,
  sourceField: string | null,
  customValue: string | null,
  leadContext: CustomCrmLeadContext
): string | undefined {
  if (sourceType === 'custom') {
    return customValue || undefined;
  }

  if (sourceType === 'store' && sourceField && leadContext.storeCredential) {
    const cred = leadContext.storeCredential;
    switch (sourceField) {
      case 'store.sid': return cred.sid || undefined;
      case 'store.storeName': return cred.storeName || undefined;
      case 'store.dealerName': return cred.dealerName || undefined;
      case 'store.storeId': return cred.storeId ? String(cred.storeId) : undefined;
    }
  }

  if (sourceType === 'dynamic' && sourceField) {
    const [category, field] = sourceField.split('.');

    if (category === 'lead') {
      const lead = leadContext.lead;
      switch (field) {
        case 'customerName': return lead.customerName || undefined;
        case 'customerEmail': return lead.customerEmail || undefined;
        case 'customerPhone': return lead.customerPhone || undefined;
        case 'loanAmount': return lead.loanAmount || undefined;
        case 'address': return lead.address || undefined;
        case 'loanType': return lead.loanType || undefined;
        case 'senderPhone': return lead.senderPhone || undefined;
      }
    } else if (category === 'extracted' && leadContext.extracted) {
      const val = leadContext.extracted[field];
      return val || undefined;
    } else if (category === 'document' && leadContext.documents) {
      const parts = sourceField.split('.');
      const docType = parts[1];
      if (!docType) return undefined;
      const modifier = parts[2];
      const docs = leadContext.documents[docType];
      if (!docs || docs.length === 0) return undefined;

      if (modifier === 'all') {
        return docs.map(d => d.url).filter(Boolean).join(',');
      }
      return docs[0]?.url || undefined;
    }
  }

  return undefined;
}

export function buildPayload(
  settings: CustomCrmSettings,
  fieldMappings: CustomCrmFieldMapping[],
  leadContext: CustomCrmLeadContext
): Record<string, string> {
  const payload: Record<string, string> = {};

  const enabledMappings = fieldMappings
    .filter(m => m.isEnabled === 'true')
    .sort((a, b) => a.sortOrder - b.sortOrder);

  for (const mapping of enabledMappings) {
    const value = resolveFieldValue(
      mapping.sourceType,
      mapping.sourceField,
      mapping.customValue,
      leadContext
    );
    if (value !== undefined) {
      payload[mapping.crmField] = value;
    }
  }

  return payload;
}

export function generateChecksumHmac(
  payload: Record<string, string>,
  secretKey: string
): string {
  const sortedKeys = Object.keys(payload).sort();
  const values = sortedKeys.map(k => payload[k]);
  const dataString = values.join('||');

  const hmac = crypto.createHmac('sha256', secretKey);
  hmac.update(dataString);
  return hmac.digest('hex');
}

export function generateCaprionChecksum(
  payload: Record<string, string>,
  secretKey: string
): string {
  const sortedKeys = Object.keys(payload).sort();
  const values = sortedKeys.map(k => (payload[k] || '').trim());
  const dataString = values.join('||');
  const stringWithSecret = dataString + secretKey;

  const hmac = crypto.createHmac('sha256', secretKey);
  hmac.update(stringWithSecret);
  return hmac.digest('hex');
}

export function verifyCaprionWebhookChecksum(
  loanId: string,
  loanAmount: string,
  urn: string,
  status: string,
  timestamp: string,
  receivedChecksum: string,
  secretKey: string
): boolean {
  if (!receivedChecksum || typeof receivedChecksum !== 'string') return false;
  const cleaned = receivedChecksum.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleaned)) return false;

  const dataString = `${loanId}|${loanAmount}|${urn}|${status}|${timestamp}`;
  const hmac = crypto.createHmac('sha256', secretKey);
  hmac.update(dataString);
  const computed = hmac.digest('hex');

  try {
    return crypto.timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(cleaned, 'hex'));
  } catch {
    return false;
  }
}

export interface SyncLeadResult {
  success: boolean;
  leadId?: string;
  applicationId?: string;
  applicantId?: string;
  message: string;
  payload?: Record<string, string>;
  responseData?: any;
}

export async function syncLead(
  settings: CustomCrmSettings,
  fieldMappings: CustomCrmFieldMapping[],
  leadContext: CustomCrmLeadContext,
  storeCredential?: CrmStoreCredential
): Promise<SyncLeadResult> {
  try {
    if (storeCredential) {
      leadContext.storeCredential = storeCredential;
    }

    const payload = buildPayload(settings, fieldMappings, leadContext);

    if (Object.keys(payload).length === 0) {
      return {
        success: false,
        message: 'No field mappings configured or no data available for sync',
      };
    }

    let secretForChecksum: string | undefined;

    if (settings.authType === 'checksum_caprion') {
      if (!storeCredential) {
        return {
          success: false,
          message: 'Caprion auth requires a matched store credential. Ensure the lead has a store_name that matches a configured store.',
          payload,
        };
      }
      try {
        secretForChecksum = decrypt(storeCredential.secret);
      } catch (e) {
        console.error('[CustomCRM] Failed to decrypt store secret:', e);
        return { success: false, message: 'Failed to decrypt store credential secret' };
      }
    } else if (settings.authType === 'checksum_hmac') {
      if (storeCredential) {
        try {
          secretForChecksum = decrypt(storeCredential.secret);
        } catch (e) {
          console.error('[CustomCRM] Failed to decrypt store secret:', e);
          return { success: false, message: 'Failed to decrypt store credential secret' };
        }
      } else if (settings.authKey) {
        try {
          secretForChecksum = decrypt(settings.authKey);
        } catch (e) {
          console.error('[CustomCRM] Failed to decrypt authKey:', e);
          return { success: false, message: 'Failed to decrypt authentication key' };
        }
      }
    }

    let decryptedAuthKey: string | undefined;
    if (settings.authKey) {
      try {
        decryptedAuthKey = decrypt(settings.authKey);
      } catch (e) {
        console.error('[CustomCRM] Failed to decrypt authKey:', e);
        return { success: false, message: 'Failed to decrypt authentication key' };
      }
    }

    if (settings.authType === 'checksum_caprion' && secretForChecksum) {
      payload['Checksum'] = generateCaprionChecksum(payload, secretForChecksum);
    } else if (settings.authType === 'checksum_hmac' && secretForChecksum) {
      payload['Checksum'] = generateChecksumHmac(payload, secretForChecksum);
    }

    const urlValidation = validateUrl(settings.apiBaseUrl || '', settings.apiEndpoint || '');
    if (!urlValidation.valid) {
      return { success: false, message: urlValidation.error || 'Invalid API URL', payload };
    }
    const url = urlValidation.fullUrl;

    const headers: Record<string, string> = {};

    if (settings.authType === 'api_key' && decryptedAuthKey) {
      const headerName = settings.authHeaderName || 'X-Api-Key';
      headers[headerName] = decryptedAuthKey;
    } else if (settings.authType === 'bearer' && decryptedAuthKey) {
      headers['Authorization'] = `Bearer ${decryptedAuthKey}`;
    }

    let response: Response;

    if (settings.contentType === 'json') {
      headers['Content-Type'] = 'application/json';
      response = await fetch(url, {
        method: settings.httpMethod || 'POST',
        headers,
        body: JSON.stringify(payload),
      });
    } else {
      const formData = new FormData();
      for (const [key, value] of Object.entries(payload)) {
        formData.append(key, value);
      }
      response = await fetch(url, {
        method: settings.httpMethod || 'POST',
        headers,
        body: formData,
      });
    }

    const responseText = await response.text();
    console.log(`[CustomCRM] Response status: ${response.status} - Body: ${responseText.slice(0, 500)}`);

    let responseData: any;
    try {
      responseData = JSON.parse(responseText);
    } catch {
      responseData = { raw: responseText };
    }

    if (!response.ok) {
      const errorMsg = responseData?.message || responseData?.error || responseData?.ExceptionMessage || `HTTP ${response.status} ${response.statusText}`;
      return {
        success: false,
        message: `CRM sync failed: ${errorMsg}`,
        payload,
        responseData,
      };
    }

    if (responseData?.success === 0 || responseData?.success === '0' || responseData?.success === false) {
      const errorMsg = responseData?.message || responseData?.error || 'CRM returned failure response';
      return {
        success: false,
        message: `CRM sync failed: ${errorMsg}`,
        payload,
        responseData,
      };
    }

    const nestedData = responseData?.data;
    const dataObj = Array.isArray(nestedData) ? nestedData[0] : (nestedData && typeof nestedData === 'object' ? nestedData : null);

    const leadId = responseData?.id || responseData?.Id || responseData?.leadId || responseData?.lead_id
      || dataObj?.id || dataObj?.Id || dataObj?.leadId || dataObj?.lead_id || undefined;
    const applicationId = responseData?.ApplicationId || responseData?.application_id || responseData?.applicationId
      || dataObj?.ApplicationId || dataObj?.application_id || dataObj?.applicationId || undefined;
    const applicantId = responseData?.ApplicantId || responseData?.applicant_id || responseData?.applicantId
      || dataObj?.ApplicantId || dataObj?.applicant_id || dataObj?.applicantId || undefined;

    return {
      success: true,
      leadId: leadId ? String(leadId) : undefined,
      applicationId: applicationId ? String(applicationId) : undefined,
      applicantId: applicantId ? String(applicantId) : undefined,
      message: `Lead synced successfully to ${settings.name || 'Custom CRM'}`,
      payload,
      responseData,
    };
  } catch (error: any) {
    console.error('[CustomCRM] syncLead error:', error);
    return {
      success: false,
      message: error.message || 'Failed to sync lead to Custom CRM',
    };
  }
}

export interface DocumentUploadResult {
  documentType: string;
  success: boolean;
  message: string;
  responseData?: any;
}

export async function uploadDocumentsToCaprion(
  settings: CustomCrmSettings,
  applicationId: string,
  applicantId: string,
  documents: Record<string, DocumentFile[]>,
  storeCredential: CrmStoreCredential,
  documentTypeMapping?: Record<string, string>
): Promise<DocumentUploadResult[]> {
  const results: DocumentUploadResult[] = [];

  const defaultDocTypeMap: Record<string, string> = {
    'pan': 'PAN Card',
    'pan_card': 'PAN Card',
    'aadhaar': 'Aadhaar Card',
    'aadhaar_card': 'Aadhaar Card',
    'aadhar': 'Aadhaar Card',
    'bank_statement': 'Bank Statement',
    'bankstatement': 'Bank Statement',
    'salary_slip': 'Salary Slip',
    'itr': 'ITR',
  };

  const docTypeMap = { ...defaultDocTypeMap, ...documentTypeMapping };

  let decryptedSecret: string;
  try {
    decryptedSecret = decrypt(storeCredential.secret);
  } catch (e) {
    console.error('[CustomCRM] Failed to decrypt store secret for doc upload:', e);
    return [{
      documentType: 'all',
      success: false,
      message: 'Failed to decrypt store credential secret',
    }];
  }

  const uploadEndpoint = (settings.apiBaseUrl || '').replace(/\/$/, '') + '/api/apiintegration/v4/UploadDocument';

  const urlValidation = validateUrl(uploadEndpoint, '');
  if (!urlValidation.valid) {
    return [{
      documentType: 'all',
      success: false,
      message: urlValidation.error || 'Invalid upload URL',
    }];
  }

  for (const [docCategory, files] of Object.entries(documents)) {
    const caprionDocType = docTypeMap[docCategory.toLowerCase()] || docCategory;

    for (const file of files) {
      try {
        const fileUrlValidation = validateUrl(file.url, '');
        if (!fileUrlValidation.valid) {
          results.push({
            documentType: caprionDocType,
            success: false,
            message: `Invalid document URL: ${fileUrlValidation.error}`,
          });
          continue;
        }

        console.log(`[CustomCRM] Uploading document: ${caprionDocType} from ${file.url}`);

        const fileResponse = await fetch(file.url);
        if (!fileResponse.ok) {
          results.push({
            documentType: caprionDocType,
            success: false,
            message: `Failed to download document from ${file.url}: HTTP ${fileResponse.status}`,
          });
          continue;
        }

        const fileBlob = await fileResponse.blob();
        const fileName = file.fileName || `${docCategory}_document.${file.mimeType?.split('/')[1] || 'jpg'}`;

        const metaPayload: Record<string, string> = {
          SID: storeCredential.sid,
          ApplicationId: applicationId,
          ApplicantId: applicantId,
          DocumentType: caprionDocType,
          Remarks: `${caprionDocType} uploaded via WhatsApp`,
        };

        const checksum = generateCaprionChecksum(metaPayload, decryptedSecret);

        const formData = new FormData();
        for (const [key, value] of Object.entries(metaPayload)) {
          formData.append(key, value);
        }
        formData.append('Checksum', checksum);
        formData.append('Files[]', fileBlob, fileName);

        const response = await fetch(uploadEndpoint, {
          method: 'POST',
          body: formData,
        });

        const responseText = await response.text();
        console.log(`[CustomCRM] Document upload response (${caprionDocType}): ${response.status} - ${responseText.slice(0, 300)}`);

        let responseData: any;
        try {
          responseData = JSON.parse(responseText);
        } catch {
          responseData = { raw: responseText };
        }

        if (response.ok) {
          results.push({
            documentType: caprionDocType,
            success: true,
            message: `${caprionDocType} uploaded successfully`,
            responseData,
          });
        } else {
          const errorMsg = responseData?.message || responseData?.error || responseData?.ExceptionMessage || `HTTP ${response.status}`;
          results.push({
            documentType: caprionDocType,
            success: false,
            message: `Failed to upload ${caprionDocType}: ${errorMsg}`,
            responseData,
          });
        }
      } catch (error: any) {
        console.error(`[CustomCRM] Document upload error (${caprionDocType}):`, error);
        results.push({
          documentType: caprionDocType,
          success: false,
          message: error.message || `Failed to upload ${caprionDocType}`,
        });
      }
    }
  }

  return results;
}

export async function syncLeadWithDocuments(
  settings: CustomCrmSettings,
  fieldMappings: CustomCrmFieldMapping[],
  leadContext: CustomCrmLeadContext,
  storeCredential?: CrmStoreCredential
): Promise<SyncLeadResult & { documentResults?: DocumentUploadResult[] }> {
  const leadResult = await syncLead(settings, fieldMappings, leadContext, storeCredential);

  if (!leadResult.success) {
    return leadResult;
  }

  if (
    settings.authType === 'checksum_caprion' &&
    storeCredential &&
    leadResult.applicationId &&
    leadResult.applicantId &&
    leadContext.documents &&
    Object.keys(leadContext.documents).length > 0
  ) {
    console.log(`[CustomCRM] Lead created (AppId: ${leadResult.applicationId}), uploading ${Object.keys(leadContext.documents).length} document type(s)`);

    const documentResults = await uploadDocumentsToCaprion(
      settings,
      leadResult.applicationId,
      leadResult.applicantId,
      leadContext.documents,
      storeCredential
    );

    const successCount = documentResults.filter(r => r.success).length;
    const failCount = documentResults.filter(r => !r.success).length;
    const docSummary = failCount > 0
      ? ` (${successCount} docs uploaded, ${failCount} failed)`
      : ` (${successCount} docs uploaded)`;

    return {
      ...leadResult,
      message: leadResult.message + docSummary,
      documentResults,
    };
  }

  return leadResult;
}

export async function testConnection(
  settings: CustomCrmSettings
): Promise<{ success: boolean; message: string }> {
  try {
    const urlValidation = validateUrl(settings.apiBaseUrl || '', settings.apiEndpoint || '');
    if (!urlValidation.valid) {
      return { success: false, message: urlValidation.error || 'Invalid API URL' };
    }
    const url = urlValidation.fullUrl;

    let decryptedAuthKey: string | undefined;
    if (settings.authKey) {
      try {
        decryptedAuthKey = decrypt(settings.authKey);
      } catch (e) {
        console.error('[CustomCRM] Failed to decrypt authKey for test:', e);
        return { success: false, message: 'Failed to decrypt authentication key' };
      }
    }

    const headers: Record<string, string> = {};

    if (settings.authType === 'api_key' && decryptedAuthKey) {
      const headerName = settings.authHeaderName || 'X-Api-Key';
      headers[headerName] = decryptedAuthKey;
    } else if (settings.authType === 'bearer' && decryptedAuthKey) {
      headers['Authorization'] = `Bearer ${decryptedAuthKey}`;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    try {
      const response = await fetch(url, {
        method: 'HEAD',
        headers,
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (response.ok || response.status === 405 || response.status === 404 || response.status === 401 || response.status === 403) {
        if (response.status === 401 || response.status === 403) {
          return {
            success: false,
            message: `Endpoint reachable but authentication failed (HTTP ${response.status}). Check your credentials.`,
          };
        }
        return {
          success: true,
          message: `Endpoint is reachable (HTTP ${response.status})`,
        };
      }

      return {
        success: false,
        message: `Endpoint returned HTTP ${response.status} ${response.statusText}`,
      };
    } catch (fetchError: any) {
      clearTimeout(timeout);
      if (fetchError.name === 'AbortError') {
        return { success: false, message: 'Connection timed out after 10 seconds' };
      }
      throw fetchError;
    }
  } catch (error: any) {
    console.error('[CustomCRM] testConnection error:', error);
    return {
      success: false,
      message: error.message || 'Failed to connect to CRM endpoint',
    };
  }
}
