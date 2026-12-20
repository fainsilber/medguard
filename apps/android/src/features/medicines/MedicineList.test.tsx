import { fireEvent, waitFor } from '@testing-library/react-native';
import { fixedClock } from '@medguard/shared/testing';
import { renderWithRepository } from '../../testUtils/renderWithRepository.js';
import { seedMedicine } from '../../testUtils/seedAlarmData.js';
import { MedicineList } from './MedicineList.js';

describe('MedicineList', () => {
  it('renders the empty state and calls onAddMedicine when "+ Add medicine" is pressed', async () => {
    const onAddMedicine = jest.fn();
    const { getByText, queryByText } = renderWithRepository(
      <MedicineList
        onAddMedicine={onAddMedicine}
        onEditMedicine={jest.fn()}
        onAddSchedule={jest.fn()}
        onEditSchedule={jest.fn()}
      />,
      { clock: fixedClock('2026-06-15T12:00:00.000Z'), dbName: 'medicine-list-smoke.db' },
    );

    await waitFor(() => expect(queryByText('No medicines yet.')).toBeTruthy());
    fireEvent.press(getByText('+ Add medicine'));

    expect(onAddMedicine).toHaveBeenCalledTimes(1);
  });

  it('shows an archived medicine once "Show archived" is ticked', async () => {
    const dbName = 'medicine-list-show-archived.db';
    await seedMedicine(dbName, {
      id: 'medicine-1',
      patientId: 'patient-1',
      name: 'Ondansetron',
      strength: '4mg',
      form: 'pill',
      asNeeded: false,
      archived: true,
      updatedAt: '2026-06-15T12:00:00.000Z',
      updatedByDeviceId: 'device-1',
      syncStatus: 'synced',
    });

    const { getByText, queryByText } = renderWithRepository(
      <MedicineList
        onAddMedicine={jest.fn()}
        onEditMedicine={jest.fn()}
        onAddSchedule={jest.fn()}
        onEditSchedule={jest.fn()}
      />,
      { clock: fixedClock('2026-06-15T12:00:00.000Z'), dbName },
    );

    await waitFor(() => expect(queryByText('No medicines yet.')).toBeTruthy());
    fireEvent.press(getByText('☐ Show archived'));

    await waitFor(() => expect(queryByText('archived')).toBeTruthy());
    expect(queryByText(/Ondansetron/)).toBeTruthy();
  });
});
