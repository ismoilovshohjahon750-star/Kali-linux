export const WIN8_GENERIC_KEYS = {
  pro: 'XHQ8N-C3MCJ-RQXB6-WCHYG-C9WKB',
  core: '334NH-RXG76-64THK-C7CKG-D3VPT',
  proN: 'HMCNV-VVBFX-7HMBH-CTY9B-B4FXY',
} as const;

export interface DetectedWin8Edition {
  index: number;
  editionName: string;
  arch: 'x86' | 'amd64';
  productKey: string;
}

export interface Win8AutounattendOptions {
  arch: 'x86' | 'amd64';
  imageIndex: number;
  productKey: string;
  username?: string;
  computerName?: string;
  shutdownOnComplete?: boolean;
}

export interface BuildTimeQemuOptions {
  isoPath: string;
  diskPath: string;
  floppyPath: string;
  ramMb: number;
  cpus: number;
  hasKvm: boolean;
  useDiskBackedRam?: boolean;
  ramBackingPath?: string;
}

function escapeXml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function selectWin8GenericProductKey(editionName: string): string {
  const lower = String(editionName || '').toLowerCase();
  if (/\bpro\b/.test(lower) && /\bn\b/.test(lower)) {
    return WIN8_GENERIC_KEYS.proN;
  }
  if (/\bpro\b/.test(lower)) {
    return WIN8_GENERIC_KEYS.pro;
  }
  return WIN8_GENERIC_KEYS.core;
}

/**
 * Parses `wiminfo` output from Windows 8.1 sources/install.wim to pick the exact
 * image index, architecture (x86 vs amd64), and matching generic install key.
 */
export function detectWin8WimEdition(wimInfoText: string): DetectedWin8Edition {
  const raw = String(wimInfoText || '');
  const blocks = raw.split(/(?=^Index:\s*\d+)/m).filter((b) => /^Index:\s*\d+/m.test(b));

  const parsed: DetectedWin8Edition[] = [];
  for (const block of blocks) {
    const idxMatch = block.match(/^Index:\s*(\d+)/m);
    if (!idxMatch) continue;
    const index = Number(idxMatch[1]);
    if (!Number.isFinite(index) || index < 1) continue;

    const nameMatch = block.match(/^Name:\s*(.+)$/m);
    const descMatch = block.match(/^Description:\s*(.+)$/m);
    const archMatch = block.match(/^Architecture:\s*(.+)$/m);

    const editionName = (nameMatch?.[1] || descMatch?.[1] || 'Windows 8.1').trim();
    const archRaw = (archMatch?.[1] || 'x86').trim().toLowerCase();
    const arch: 'x86' | 'amd64' =
      archRaw.includes('64') || archRaw.includes('amd64') ? 'amd64' : 'x86';

    parsed.push({
      index,
      editionName,
      arch,
      productKey: selectWin8GenericProductKey(editionName),
    });
  }

  if (parsed.length === 0) {
    return {
      index: 1,
      editionName: 'Windows 8.1 Pro',
      arch: 'x86',
      productKey: WIN8_GENERIC_KEYS.pro,
    };
  }

  // Prefer Windows 8.1 Core/Standard (lighter footprint) or fall back to index 1
  const coreMatch = parsed.find(
    (img) => !/\bpro\b/i.test(img.editionName) && !/\bn\b/i.test(img.editionName),
  );
  return coreMatch || parsed[0];
}

/**
 * Generates a Windows 8.1 Autounattend.xml answer file that performs a 100% hands-free
 * installation onto Disk 0, skips OOBE, enables permanent auto-logon straight to the Desktop,
 * disables hibernation & trims temp bloat, and cleanly powers off the VM once the desktop opens.
 */
export function buildWin8AutounattendXml(opts: Win8AutounattendOptions): string {
  const arch = opts.arch === 'amd64' ? 'amd64' : 'x86';
  const imageIndex = Math.max(1, Math.floor(opts.imageIndex || 1));
  const productKey = escapeXml(opts.productKey || WIN8_GENERIC_KEYS.pro);
  const username = escapeXml((opts.username || 'User').trim() || 'User');
  const computerName = escapeXml((opts.computerName || 'WIN8-VM').trim() || 'WIN8-VM');
  const shutdownCommandXml =
    opts.shutdownOnComplete === false
      ? ''
      : `
        <SynchronousCommand wcm:action="add">
          <Order>5</Order>
          <CommandLine>cmd /c shutdown /s /t 15 /c "Windows 8.1 build-time installation complete"</CommandLine>
          <Description>Cleanly power off VM to finish Docker image build</Description>
        </SynchronousCommand>`;

  return `<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend">
  <settings pass="windowsPE">
    <component name="Microsoft-Windows-International-Core-WinPE" processorArchitecture="${arch}" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <SetupUILanguage>
        <UILanguage>en-US</UILanguage>
      </SetupUILanguage>
      <InputLocale>en-US</InputLocale>
      <SystemLocale>en-US</SystemLocale>
      <UILanguage>en-US</UILanguage>
      <UserLocale>en-US</UserLocale>
    </component>
    <component name="Microsoft-Windows-Setup" processorArchitecture="${arch}" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <DiskConfiguration>
        <Disk wcm:action="add">
          <DiskID>0</DiskID>
          <WillWipeDisk>true</WillWipeDisk>
          <CreatePartitions>
            <CreatePartition wcm:action="add">
              <Order>1</Order>
              <Type>Primary</Type>
              <Extend>true</Extend>
            </CreatePartition>
          </CreatePartitions>
          <ModifyPartitions>
            <ModifyPartition wcm:action="add">
              <Order>1</Order>
              <PartitionID>1</PartitionID>
              <Format>NTFS</Format>
              <Label>Windows8</Label>
              <Letter>C</Letter>
              <Active>true</Active>
            </ModifyPartition>
          </ModifyPartitions>
        </Disk>
        <WillShowUI>OnError</WillShowUI>
      </DiskConfiguration>
      <ImageInstall>
        <OSImage>
          <InstallFrom>
            <MetaData wcm:action="add">
              <Key>/IMAGE/INDEX</Key>
              <Value>${imageIndex}</Value>
            </MetaData>
          </InstallFrom>
          <InstallTo>
            <DiskID>0</DiskID>
            <PartitionID>1</PartitionID>
          </InstallTo>
          <WillShowUI>OnError</WillShowUI>
        </OSImage>
      </ImageInstall>
      <UserData>
        <AcceptEula>true</AcceptEula>
        <FullName>${username}</FullName>
        <Organization>Workgroup</Organization>
        <ProductKey>
          <Key>${productKey}</Key>
          <WillShowUI>Never</WillShowUI>
        </ProductKey>
      </UserData>
    </component>
  </settings>

  <settings pass="specialize">
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="${arch}" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <ComputerName>${computerName}</ComputerName>
      <TimeZone>UTC</TimeZone>
      <ShowWindowsLive>false</ShowWindowsLive>
    </component>
  </settings>

  <settings pass="oobeSystem">
    <component name="Microsoft-Windows-International-Core" processorArchitecture="${arch}" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <InputLocale>en-US</InputLocale>
      <SystemLocale>en-US</SystemLocale>
      <UILanguage>en-US</UILanguage>
      <UserLocale>en-US</UserLocale>
    </component>
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="${arch}" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideLocalAccountScreen>true</HideLocalAccountScreen>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <NetworkLocation>Work</NetworkLocation>
        <ProtectYourPC>3</ProtectYourPC>
        <SkipMachineOOBE>true</SkipMachineOOBE>
        <SkipUserOOBE>true</SkipUserOOBE>
      </OOBE>
      <UserAccounts>
        <LocalAccounts>
          <LocalAccount wcm:action="add">
            <Name>${username}</Name>
            <DisplayName>${username}</DisplayName>
            <Group>Administrators</Group>
            <Password>
              <Value></Value>
              <PlainText>true</PlainText>
            </Password>
          </LocalAccount>
        </LocalAccounts>
      </UserAccounts>
      <AutoLogon>
        <Enabled>true</Enabled>
        <Username>${username}</Username>
        <LogonCount>999999</LogonCount>
        <Password>
          <Value></Value>
          <PlainText>true</PlainText>
        </Password>
      </AutoLogon>
      <FirstLogonCommands>
        <SynchronousCommand wcm:action="add">
          <Order>1</Order>
          <CommandLine>cmd /c powercfg /h off</CommandLine>
          <Description>Disable hibernation to free disk space</Description>
        </SynchronousCommand>
        <SynchronousCommand wcm:action="add">
          <Order>2</Order>
          <CommandLine>cmd /c reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartPage" /v OpenAtLogon /t REG_DWORD /d 0 /f</CommandLine>
          <Description>Boot directly to classic Desktop instead of Start screen</Description>
        </SynchronousCommand>
        <SynchronousCommand wcm:action="add">
          <Order>3</Order>
          <CommandLine>cmd /c reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management" /v PagingFiles /t REG_MULTI_SZ /d "C:\\pagefile.sys 256 512" /f</CommandLine>
          <Description>Limit pagefile size for low-RAM containers</Description>
        </SynchronousCommand>
        <SynchronousCommand wcm:action="add">
          <Order>4</Order>
          <CommandLine>cmd /c echo READY &gt; C:\\win8-ready.txt &amp; del /f /q %TEMP%\\*.* 2&gt;nul</CommandLine>
          <Description>Mark image ready and clean temp files</Description>
        </SynchronousCommand>${shutdownCommandXml}
      </FirstLogonCommands>
    </component>
  </settings>
</unattend>
`;
}

/**
 * Builds headless QEMU CLI arguments for build-time unattended Windows 8.1 installation.
 * Uses bootindex=1 on disk0 and bootindex=2 on cd0:
 * - On boot #1 (empty disk0), SeaBIOS falls through to cd0 and starts Windows Setup immediately.
 * - After Windows writes its bootloader to disk0, reboots #2 and #3 boot straight from disk0.
 * - FirstLogonCommands powers off the VM cleanly once the Desktop is ready.
 */
export function buildBuildTimeQemuArgs(opts: BuildTimeQemuOptions): string[] {
  const ramMb = Math.max(1024, Math.min(4096, Math.floor(opts.ramMb || 1536)));
  const cpus = Math.max(1, Math.min(4, Math.floor(opts.cpus || 2)));
  const ramBackingPath = opts.ramBackingPath || '/tmp/win8-build-ram.bin';

  const memoryArgs = opts.useDiskBackedRam
    ? [
        '-m',
        String(ramMb),
        '-object',
        `memory-backend-file,id=ram0,size=${ramMb}M,mem-path=${ramBackingPath},share=on,discard-data=on`,
        '-machine',
        'pc,memory-backend=ram0',
      ]
    : ['-m', String(ramMb)];

  const accelArgs = opts.hasKvm
    ? ['-accel', 'kvm', '-cpu', 'host']
    : ['-accel', cpus > 1 ? 'tcg,thread=multi,tb-size=128' : 'tcg,tb-size=96', '-cpu', 'Westmere'];

  return [
    '-name',
    'Windows 8 Build Installer',
    '-display',
    'none',
    '-rtc',
    'base=localtime',
    '-device',
    'ahci,id=ahci',
    '-drive',
    `id=disk0,file=${opts.diskPath},if=none,format=qcow2,cache=unsafe,aio=threads`,
    '-device',
    'ide-hd,drive=disk0,bus=ahci.0,bootindex=1',
    '-drive',
    `id=cd0,file=${opts.isoPath},if=none,media=cdrom,readonly=on,aio=threads`,
    '-device',
    'ide-cd,drive=cd0,bus=ahci.1,bootindex=2',
    '-drive',
    `file=${opts.floppyPath},if=floppy,format=raw,readonly=on`,
    ...memoryArgs,
    '-smp',
    String(cpus),
    ...accelArgs,
    '-usb',
    '-device',
    'usb-tablet',
    '-vga',
    'std',
    '-nic',
    'none',
  ];
}
