import { TallyClient } from '../tally/client';
import { logger } from '../utils/logger';

/**
 * The allowed TallyPrime licence serial numbers this build can run against.
 * Per-customer: configured for customer Tally serial numbers.
 * (TallyPrime > F1 Help > Licence Information > "Serial Number")
 */
export const LICENSED_TALLY_SERIALS: string[] = ['765248040', '741042099'];

export const LICENSED_TALLY_SERIAL = LICENSED_TALLY_SERIALS[0];

export type LicenseStatus = 'pending' | 'valid' | 'invalid' | 'unreachable';

export interface LicenseState {
  status: LicenseStatus;
  /** Serial number read from the running TallyPrime (if it could be read). */
  detectedSerial?: string;
  message: string;
  checkedAt?: string;
}

const LICENSE_TAG = 'ADVLICSERIAL';

/**
 * Asks the running TallyPrime for its licence serial number using a TDL Collection query.
 */
export const TALLY_LICENSE_REQUEST_XML = `<ENVELOPE>
 <HEADER>
  <VERSION>1</VERSION>
  <TALLYREQUEST>Export</TALLYREQUEST>
  <TYPE>Collection</TYPE>
  <ID>ADV License Coll</ID>
 </HEADER>
 <BODY>
  <DESC>
   <STATICVARIABLES>
    <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   </STATICVARIABLES>
   <TDL>
    <TDLMESSAGE>
     <COLLECTION NAME="ADV License Coll" ISMODIFY="No" ISFIXED="No">
      <TYPE>Company</TYPE>
      <COMPUTE>${LICENSE_TAG} : $$LicenseInfo:SerialNumber</COMPUTE>
     </COLLECTION>
    </TDLMESSAGE>
   </TDL>
  </DESC>
 </BODY>
</ENVELOPE>`;

export function parseSerialFromResponse(xml: string): string | null {
  const m = new RegExp(`<(?:${LICENSE_TAG}|LICSERIAL)[^>]*>\\s*([^<]*?)\\s*</(?:${LICENSE_TAG}|LICSERIAL)>`, 'i').exec(xml || '');
  const value = m ? m[1].replace(/\s+/g, '') : '';
  return value || null;
}

/**
 * One-time licence gate. The serial number is read from TallyPrime and compared to the
 * authorized serial numbers. A successful (or failed) comparison is remembered for the life
 * of the process, so Tally is asked only once - when the application is opened. If Tally cannot
 * be reached yet, the check is simply retried the next time it is needed.
 */
export class TallyLicenseGuard {
  private state: LicenseState = { status: 'pending', message: 'Licence not verified yet.' };
  private inFlight: Promise<LicenseState> | null = null;
  private expectedSerials: string[];

  constructor(
    private getClient: () => TallyClient,
    expectedSerials: string[] | string = LICENSED_TALLY_SERIALS
  ) {
    this.expectedSerials = Array.isArray(expectedSerials)
      ? expectedSerials
      : [expectedSerials];
  }

  public getState(): LicenseState {
    return { ...this.state };
  }

  public isLicensed(): boolean {
    return this.state.status === 'valid';
  }

  /** Verifies once; a definitive result (valid / invalid) is cached and never re-checked. */
  public async verify(signal?: AbortSignal): Promise<LicenseState> {
    if (this.state.status === 'valid' || this.state.status === 'invalid') {
      return this.getState();
    }
    if (!this.inFlight) {
      this.inFlight = this.check(signal).finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  private async check(signal?: AbortSignal): Promise<LicenseState> {
    const checkedAt = new Date().toISOString();
    let xml: string;
    try {
      xml = await this.getClient().sendXml(TALLY_LICENSE_REQUEST_XML, 10000, signal);
    } catch (err: any) {
      this.state = {
        status: 'unreachable',
        message: `Could not read the TallyPrime licence serial number: ${err.message}`,
        checkedAt,
      };
      logger.warn(`[License] ${this.state.message}`);
      return this.getState();
    }

    const serial = parseSerialFromResponse(xml);
    if (!serial) {
      logger.warn(`[License] TallyPrime returned no serial number. Raw response: ${(xml || '').slice(0, 300)}`);
      this.state = {
        status: 'invalid',
        message: 'Could not read the serial number from TallyPrime. Open TallyPrime with a licensed serial number and restart this application.',
        checkedAt,
      };
      return this.getState();
    }

    const normalizedDetected = serial.replace(/\s+/g, '');
    const isMatched = this.expectedSerials.some(
      (s) => s.replace(/\s+/g, '') === normalizedDetected
    );

    if (isMatched) {
      this.state = { status: 'valid', detectedSerial: serial, message: 'Licensed TallyPrime serial number verified.', checkedAt };
      logger.info(`[License] TallyPrime serial number ${serial} verified.`);
    } else {
      this.state = {
        status: 'invalid',
        detectedSerial: serial,
        message: `This application is not licensed for TallyPrime serial number ${serial}. Mail dispatch is disabled.`,
        checkedAt,
      };
      logger.error(`[License] ${this.state.message}`);
    }
    return this.getState();
  }
}
