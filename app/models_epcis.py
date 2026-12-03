"""Acknowledgments written by the tenant-scoped EPCIS test receiver."""
from sqlalchemy import Column, DateTime, ForeignKey, Integer, String

from app.core.tenancy import TenantScoped
from app.database import Base


class EpcisReceipt(TenantScoped, Base):
    __tablename__ = "epcis_receipts"

    event_id = Column(Integer, ForeignKey("domain_events.id", ondelete="CASCADE"), primary_key=True)
    capture_id = Column(String(36), nullable=False)
    received_at = Column(DateTime, nullable=False)
